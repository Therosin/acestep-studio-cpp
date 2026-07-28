import { Router, Response } from 'express';
import multer from 'multer';
import path from 'path';
import { existsSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { pool } from '../db/pool.js';
import { generateUUID } from '../db/sqlite.js';
import { config } from '../config/index.js';
import { authMiddleware, AuthenticatedRequest } from '../middleware/auth.js';
import { getGradioClient } from '../services/gradio-client.js';
import {
  generateMusicViaAPI,
  getJobStatus,
  getAudioStream,
  discoverEndpoints,
  checkSpaceHealth,
  cleanupJob,
  cancelJob,
  cancelAllJobs,
  getJobRawResponse,
  downloadAudioToBuffer,
  resolvePythonPath,
} from '../services/acestep.js';
import { getStorageProvider } from '../services/storage/factory.js';
import { tagMp3Buffer, fetchCoverImage } from '../services/id3-tagger.js';

const router = Router();

// Auto-generate a song title from lyrics or style when none is provided
function autoTitle(params: { title?: string; lyrics?: string; instrumental?: boolean; style?: string; songDescription?: string }): string {
  if (params.title?.trim()) return params.title.trim();

  // Trim to max 2 phrases, cut at sentence end, max 50 chars
  function trimTitle(raw: string): string {
    // Strip parentheses wrappers like (Вою, спасу)
    let t = raw.replace(/^\((.+)\)$/, '$1').trim();
    // Cut at first sentence boundary (. ! ?) if present
    const sentenceEnd = t.search(/[.!?]\s/);
    if (sentenceEnd > 0 && sentenceEnd < 50) {
      t = t.slice(0, sentenceEnd + 1).trim();
    }
    // Cut at second comma
    const parts = t.split(',');
    if (parts.length > 2) {
      t = parts.slice(0, 2).join(',').trim();
    }
    // Cut at 50 chars on word boundary
    if (t.length > 50) {
      t = t.slice(0, 50).replace(/\s+\S*$/, '').trimEnd() + '…';
    }
    return t;
  }

  // Try first meaningful lyric line from chorus, then fallback to any section
  if (!params.instrumental && params.lyrics) {
    const lines = params.lyrics.split('\n');

    // Look for first text line after [Chorus] / [Припев] / [Hook]
    let inChorus = false;
    for (const line of lines) {
      const t = line.trim();
      if (/^\[(chorus|припев|hook)/i.test(t)) {
        inChorus = true;
        continue;
      }
      if (inChorus && t && !/^\[.*\]$/.test(t)) {
        return trimTitle(t);
      }
      if (inChorus && /^\[/.test(t)) {
        inChorus = false;
      }
    }

    // Fallback: first meaningful line from any section
    for (const line of lines) {
      const t = line.trim();
      if (t && !/^\[.*\]$/.test(t)) {
        return trimTitle(t);
      }
    }
  }

  // Fall back to style or description — max 2 phrases
  const source = params.style || params.songDescription || '';
  if (source) {
    return trimTitle(source);
  }

  return 'Untitled';
}

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB max
  fileFilter: (_req, file, cb) => {
    const allowedTypes = [
      'audio/mpeg',
      'audio/mp3', // Alternative MIME type for MP3
      'audio/mpeg3',
      'audio/x-mpeg-3',
      'audio/wav',
      'audio/x-wav',
      'audio/flac',
      'audio/x-flac',
      'audio/mp4',
      'audio/x-m4a',
      'audio/aac',
      'audio/ogg',
      'audio/webm',
      'video/mp4',
    ];

    // Also check file extension as fallback
    const allowedExtensions = ['.mp3', '.wav', '.flac', '.m4a', '.mp4', '.aac', '.ogg', '.webm', '.opus'];
    const fileExt = file.originalname.toLowerCase().match(/\.[^.]+$/)?.[0];

    if (allowedTypes.includes(file.mimetype) || (fileExt && allowedExtensions.includes(fileExt))) {
      cb(null, true);
    } else {
      cb(new Error(`Invalid file type. Only common audio formats are allowed. Received: ${file.mimetype} (${file.originalname})`));
    }
  }
});

interface GenerateBody {
  // Mode
  customMode: boolean;

  // Simple Mode
  songDescription?: string;

  // Custom Mode
  lyrics: string;
  style: string;
  title: string;

  // Common
  instrumental: boolean;
  vocalLanguage?: string;

  // Music Parameters
  duration?: number;
  bpm?: number;
  keyScale?: string;
  timeSignature?: string;

  // Generation Settings
  inferenceSteps?: number;
  guidanceScale?: number;
  batchSize?: number;
  randomSeed?: boolean;
  seed?: number;
  thinking?: boolean;
  enhance?: boolean;
  audioFormat?: 'mp3' | 'flac';
  inferMethod?: 'ode' | 'sde';
  shift?: number;

  // LM Parameters
  lmTemperature?: number;
  lmCfgScale?: number;
  lmTopK?: number;
  lmTopP?: number;
  lmNegativePrompt?: string;
  lmModel?: string;

  // Expert Parameters
  referenceAudioUrl?: string;
  sourceAudioUrl?: string;
  referenceAudioTitle?: string;
  sourceAudioTitle?: string;
  audioCodes?: string;
  repaintingStart?: number;
  repaintingEnd?: number;
  instruction?: string;
  audioCoverStrength?: number;
  taskType?: string;
  useAdg?: boolean;
  cfgIntervalStart?: number;
  cfgIntervalEnd?: number;
  customTimesteps?: string;
  useCotMetas?: boolean;
  useCotCaption?: boolean;
  useCotLanguage?: boolean;
  autogen?: boolean;
  constrainedDecodingDebug?: boolean;
  allowLmBatch?: boolean;
  getScores?: boolean;
  getLrc?: boolean;
  scoreScale?: number;
  lmBatchChunkSize?: number;
  trackName?: string;
  completeTrackClasses?: string[];
  isFormatCaption?: boolean;

  // v1.5 XL parameters
  coverNoiseStrength?: number;
  samplerMode?: string;
  schedulerType?: string;
  velocityNormThreshold?: number;
  velocityEmaFactor?: number;
  mp3Bitrate?: string;
  mp3SampleRate?: number;
  enableNormalization?: boolean;
  normalizationDb?: number;
  fadeInDuration?: number;
  fadeOutDuration?: number;
  latentShift?: number;
  latentRescale?: number;
  repaintMode?: 'conservative' | 'balanced' | 'aggressive';
  repaintStrength?: number;

  // Model selection
  ditModel?: string;
}

router.post('/upload-audio', authMiddleware, (req: AuthenticatedRequest, res: Response, next: Function) => {
  audioUpload.single('audio')(req, res, (err: any) => {
    if (err) {
      res.status(400).json({ error: err.message || 'Invalid file upload' });
      return;
    }
    next();
  });
}, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!req.file) {
      res.status(400).json({ error: 'Audio file is required' });
      return;
    }

    const storage = getStorageProvider();
    const decodedName = Buffer.from(req.file.originalname || '', 'latin1').toString('utf8');
    const extFromName = path.extname(decodedName).toLowerCase();
    const extFromType = (() => {
      switch (req.file.mimetype) {
        case 'audio/mpeg':
          return '.mp3';
        case 'audio/wav':
        case 'audio/x-wav':
          return '.wav';
        case 'audio/flac':
        case 'audio/x-flac':
          return '.flac';
        case 'audio/ogg':
          return '.ogg';
        case 'audio/mp4':
        case 'audio/x-m4a':
        case 'audio/aac':
          return '.m4a';
        case 'audio/webm':
          return '.webm';
        case 'video/mp4':
          return '.mp4';
        default:
          return '';
      }
    })();
    const ext = extFromName || extFromType || '.audio';
    const key = `references/${req.user!.id}/${Date.now()}-${generateUUID()}${ext}`;
    const storedKey = await storage.upload(key, req.file.buffer, req.file.mimetype);
    const publicUrl = storage.getPublicUrl(storedKey);

    res.json({ url: publicUrl, key: storedKey });
  } catch (error) {
    console.error('Upload reference audio error:', error);
    res.status(500).json({ error: 'Failed to upload audio' });
  }
});

router.post('/', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const {
      customMode,
      songDescription,
      lyrics,
      style,
      title,
      instrumental,
      vocalLanguage,
      duration,
      bpm,
      keyScale,
      timeSignature,
      inferenceSteps,
      guidanceScale,
      batchSize,
      randomSeed,
      seed,
      thinking,
      enhance,
      audioFormat,
      inferMethod,
      shift,
      lmTemperature,
      lmCfgScale,
      lmTopK,
      lmTopP,
      lmNegativePrompt,
      lmModel,
      referenceAudioUrl,
      sourceAudioUrl,
      referenceAudioTitle,
      sourceAudioTitle,
      audioCodes,
      repaintingStart,
      repaintingEnd,
      instruction,
      audioCoverStrength,
      taskType,
      useAdg,
      cfgIntervalStart,
      cfgIntervalEnd,
      customTimesteps,
      useCotMetas,
      useCotCaption,
      useCotLanguage,
      autogen,
      constrainedDecodingDebug,
      allowLmBatch,
      getScores,
      getLrc,
      scoreScale,
      lmBatchChunkSize,
      trackName,
      completeTrackClasses,
      isFormatCaption,
      coverNoiseStrength,
      samplerMode,
      schedulerType,
      velocityNormThreshold,
      velocityEmaFactor,
      mp3Bitrate,
      mp3SampleRate,
      enableNormalization,
      normalizationDb,
      fadeInDuration,
      fadeOutDuration,
      latentShift,
      latentRescale,
      repaintMode,
      repaintStrength,
      ditModel,
    } = req.body as GenerateBody;

    if (!customMode && !songDescription) {
      res.status(400).json({ error: 'Song description required for simple mode' });
      return;
    }

    if (customMode && !style && !lyrics && !referenceAudioUrl) {
      res.status(400).json({ error: 'Style, lyrics, or reference audio required for custom mode' });
      return;
    }

    const submittedDitModel = ditModel || activeLoadedModel || undefined;
    const submittedLmModel = lmModel !== undefined ? lmModel : (activeLmModel || undefined);
    const params = {
      customMode,
      songDescription,
      lyrics,
      style,
      title,
      instrumental,
      vocalLanguage,
      duration,
      bpm,
      keyScale,
      timeSignature,
      inferenceSteps,
      guidanceScale,
      batchSize,
      randomSeed,
      seed,
      thinking,
      enhance,
      audioFormat,
      inferMethod,
      shift,
      lmTemperature,
      lmCfgScale,
      lmTopK,
      lmTopP,
      lmNegativePrompt,
      lmModel: submittedLmModel,
      referenceAudioUrl,
      sourceAudioUrl,
      referenceAudioTitle,
      sourceAudioTitle,
      audioCodes,
      repaintingStart,
      repaintingEnd,
      instruction,
      audioCoverStrength,
      taskType,
      useAdg,
      cfgIntervalStart,
      cfgIntervalEnd,
      customTimesteps,
      useCotMetas,
      useCotCaption,
      useCotLanguage,
      autogen,
      constrainedDecodingDebug,
      allowLmBatch,
      getScores,
      getLrc,
      scoreScale,
      lmBatchChunkSize,
      trackName,
      completeTrackClasses,
      isFormatCaption,
      coverNoiseStrength,
      samplerMode,
      schedulerType,
      velocityNormThreshold,
      velocityEmaFactor,
      mp3Bitrate,
      mp3SampleRate,
      enableNormalization,
      normalizationDb,
      fadeInDuration,
      fadeOutDuration,
      latentShift,
      latentRescale,
      repaintMode,
      repaintStrength,
      ditModel: submittedDitModel,
    };

    // Create job record in database
    const localJobId = generateUUID();
    await pool.query(
      `INSERT INTO generation_jobs (id, user_id, status, params, created_at, updated_at)
       VALUES (?, ?, 'queued', ?, datetime('now'), datetime('now'))`,
      [localJobId, req.user!.id, JSON.stringify(params)]
    );

    // Generation params logged

    // Start generation
    const { jobId: hfJobId } = await generateMusicViaAPI(params);

    // Update job with ACE-Step task ID
    await pool.query(
      `UPDATE generation_jobs SET acestep_task_id = ?, status = 'running', updated_at = datetime('now') WHERE id = ?`,
      [hfJobId, localJobId]
    );

    res.json({
      jobId: localJobId,
      status: 'queued',
      queuePosition: 1,
    });
  } catch (error) {
    console.error('Generate error:', error);
    res.status(500).json({ error: (error as Error).message || 'Generation failed' });
  }
});

router.get('/status/:jobId', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const jobResult = await pool.query(
      `SELECT id, user_id, acestep_task_id, status, params, result, error, created_at
       FROM generation_jobs
       WHERE id = ?`,
      [req.params.jobId]
    );

    if (jobResult.rows.length === 0) {
      res.status(404).json({ error: 'Job not found' });
      return;
    }

    const job = jobResult.rows[0];

    if (job.user_id !== req.user!.id) {
      res.status(403).json({ error: 'Access denied' });
      return;
    }

    // If job is still running, check ACE-Step status
    if (['pending', 'queued', 'running'].includes(job.status) && job.acestep_task_id) {
      try {
        const aceStatus = await getJobStatus(job.acestep_task_id);

        if (aceStatus.status !== job.status) {
          // Use optimistic lock: only update if status hasn't changed (prevents duplicate song creation)
          let updateQuery = `UPDATE generation_jobs SET status = ?, updated_at = datetime('now')`;
          const updateParams: unknown[] = [aceStatus.status];

          if (aceStatus.status === 'succeeded' && aceStatus.result) {
            updateQuery += `, result = ?`;
            updateParams.push(JSON.stringify(aceStatus.result));
          } else if (aceStatus.status === 'failed' && aceStatus.error) {
            updateQuery += `, error = ?`;
            updateParams.push(aceStatus.error);
          }

          updateQuery += ` WHERE id = ? AND status = ?`;
          updateParams.push(req.params.jobId, job.status);

          const updateResult = await pool.query(updateQuery, updateParams);
          const wasUpdated = updateResult.rowCount > 0;

          // If succeeded AND we were the first to update (optimistic lock), create song records
          if (aceStatus.status === 'succeeded' && aceStatus.result && wasUpdated) {
            const params = typeof job.params === 'string' ? JSON.parse(job.params) : job.params;
            const audioUrls = aceStatus.result.audioUrls.filter((url: string) => {
              const lower = url.toLowerCase();
              return lower.endsWith('.mp3') || lower.endsWith('.flac') || lower.endsWith('.wav');
            });
            const localPaths: string[] = [];
            const storage = getStorageProvider();

            for (let i = 0; i < audioUrls.length; i++) {
              const audioUrl = audioUrls[i];
              const variationSuffix = audioUrls.length > 1 ? ` (v${i + 1})` : '';
              const songTitle = autoTitle(params) + variationSuffix;

              const songId = generateUUID();

              try {
                let { buffer } = await downloadAudioToBuffer(audioUrl);
                const ext = audioUrl.includes('.flac') ? '.flac' : '.mp3';

                // Tag MP3 with ID3 metadata (title, artist, cover, lyrics)
                if (ext === '.mp3') {
                  try {
                    const cover = await fetchCoverImage(songId);
                    buffer = tagMp3Buffer(buffer, {
                      title: songTitle,
                      artist: req.user!.username || 'ACE-Step Studio',
                      genre: params.style?.split(',')[0]?.trim(),
                      lyrics: params.instrumental ? undefined : params.lyrics,
                      bpm: aceStatus.result.bpm || params.bpm,
                      coverBuffer: cover?.buffer,
                      coverMimeType: cover?.mimeType,
                    });
                  } catch (tagErr) {
                    console.warn('ID3 tagging failed, saving without tags:', tagErr);
                  }
                }

                const storageKey = `${req.user!.id}/${songId}${ext}`;
                await storage.upload(storageKey, buffer, `audio/${ext.slice(1)}`);
                const storedPath = storage.getPublicUrl(storageKey);

                // Get LRC for this specific audio track (by index)
                const trackLrc = aceStatus.result.lrcData?.[i] || null;

                await pool.query(
                  `INSERT INTO songs (id, user_id, title, lyrics, style, caption, audio_url,
                                      duration, bpm, key_scale, time_signature, tags, is_public, generation_params,
                                      dit_model, lm_model, lm_backend, generation_time, lrc_content, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
                  [
                    songId,
                    req.user!.id,
                    songTitle,
                    params.instrumental ? '[Instrumental]' : params.lyrics,
                    params.style,
                    params.style,
                    storedPath,
                    aceStatus.result.duration && aceStatus.result.duration > 0 ? aceStatus.result.duration : (params.duration && params.duration > 0 ? params.duration : 0),
                    aceStatus.result.bpm || params.bpm,
                    aceStatus.result.keyScale || params.keyScale,
                    aceStatus.result.timeSignature || params.timeSignature,
                    JSON.stringify([]),
                    JSON.stringify(params),
                    params.ditModel || null,
                    params.lmModel ?? null,
                    activeLmBackend,
                    aceStatus.result.generationTime || null,
                    trackLrc,
                  ]
                );

                localPaths.push(storedPath);
              } catch (downloadError) {
                console.error(`Failed to download audio ${i + 1}:`, downloadError);
                // Still create song record with remote URL
                const trackLrcFallback = aceStatus.result.lrcData?.[i] || null;
                await pool.query(
                  `INSERT INTO songs (id, user_id, title, lyrics, style, caption, audio_url,
                                      duration, bpm, key_scale, time_signature, tags, is_public, generation_params,
                                      dit_model, lm_model, lm_backend, generation_time, lrc_content, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
                  [
                    songId,
                    req.user!.id,
                    songTitle,
                    params.instrumental ? '[Instrumental]' : params.lyrics,
                    params.style,
                    params.style,
                    audioUrl,
                    aceStatus.result.duration && aceStatus.result.duration > 0 ? aceStatus.result.duration : (params.duration && params.duration > 0 ? params.duration : 0),
                    aceStatus.result.bpm || params.bpm,
                    aceStatus.result.keyScale || params.keyScale,
                    aceStatus.result.timeSignature || params.timeSignature,
                    JSON.stringify([]),
                    JSON.stringify(params),
                    params.ditModel || null,
                    params.lmModel ?? null,
                    activeLmBackend,
                    aceStatus.result.generationTime || null,
                    trackLrcFallback,
                  ]
                );
                localPaths.push(audioUrl);
              }
            }

            aceStatus.result.audioUrls = localPaths;
            cleanupJob(job.acestep_task_id);
          }
        }

        res.json({
          jobId: req.params.jobId,
          status: aceStatus.status,
          queuePosition: aceStatus.queuePosition,
          etaSeconds: aceStatus.etaSeconds,
          progress: aceStatus.progress,
          stage: aceStatus.stage,
          result: aceStatus.result,
          error: aceStatus.error,
        });
        return;
      } catch (aceError) {
        console.error('ACE-Step status check error:', aceError);
      }
    }

    // Return stored status
    res.json({
      jobId: req.params.jobId,
      status: job.status,
      progress: undefined,
      stage: undefined,
      result: job.result && typeof job.result === 'string' ? JSON.parse(job.result) : job.result,
      error: job.error,
    });
  } catch (error) {
    console.error('Status check error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/generate/cancel/:jobId — Cancel a single job
router.post('/cancel/:jobId', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { jobId } = req.params;

    // Cancel in the acestep queue
    const cancelled = cancelJob(jobId);

    // Also update DB status
    await pool.query(
      `UPDATE generation_jobs SET status = 'failed', error = 'Cancelled by user', updated_at = datetime('now')
       WHERE id = ? AND user_id = ? AND status IN ('queued', 'running', 'pending')`,
      [jobId, req.user!.id]
    );

    res.json({ cancelled });
  } catch (error) {
    console.error('Cancel error:', error);
    res.status(500).json({ error: 'Failed to cancel' });
  }
});

// POST /api/generate/cancel-all — Cancel all queued and running jobs for the user
router.post('/cancel-all', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    // Cancel all in the acestep queue
    const count = cancelAllJobs();

    // Also update DB
    const result = await pool.query(
      `UPDATE generation_jobs SET status = 'failed', error = 'Cancelled by user', updated_at = datetime('now')
       WHERE user_id = ? AND status IN ('queued', 'running', 'pending')`,
      [req.user!.id]
    );

    res.json({ cancelled: count || result.rowCount || 0 });
  } catch (error) {
    console.error('Cancel all error:', error);
    res.status(500).json({ error: 'Failed to cancel' });
  }
});

// POST /api/generate/reset — Hard reset: cancel + interrupt Gradio DiT diffusion
router.post('/reset', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    // 1. Cancel all queued jobs
    cancelAllJobs();

    // 2. Update DB
    await pool.query(
      `UPDATE generation_jobs SET status = 'failed', error = 'Reset by user', updated_at = datetime('now')
       WHERE user_id = ? AND status IN ('queued', 'running', 'pending')`,
      [req.user!.id]
    );

    // 3. Send cancel to Gradio to interrupt DiT diffusion loop
    let gradioCancel = false;
    try {
      const r = await fetch(`${config.acestep.apiUrl}/v1/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(3000),
      });
      if (r.ok) gradioCancel = true;
    } catch {}

    res.json({ reset: true, gradioCancel });
  } catch (error) {
    console.error('Reset error:', error);
    res.status(500).json({ error: 'Failed to reset' });
  }
});

// Audio proxy endpoint
router.get('/audio', async (req, res: Response) => {
  try {
    const audioPath = req.query.path as string;
    if (!audioPath) {
      res.status(400).json({ error: 'Path required' });
      return;
    }

    const audioResponse = await getAudioStream(audioPath);

    if (!audioResponse.ok) {
      res.status(audioResponse.status).json({ error: 'Failed to fetch audio' });
      return;
    }

    const contentType = audioResponse.headers.get('content-type');
    if (contentType) {
      res.setHeader('Content-Type', contentType);
    }

    const contentLength = audioResponse.headers.get('content-length');
    if (contentLength) {
      res.setHeader('Content-Length', contentLength);
    }

    const reader = audioResponse.body?.getReader();
    if (!reader) {
      res.status(500).json({ error: 'Failed to read audio stream' });
      return;
    }

    const pump = async (): Promise<void> => {
      const { done, value } = await reader.read();
      if (done) {
        res.end();
        return;
      }
      res.write(value);
      return pump();
    };

    await pump();
  } catch (error) {
    console.error('Audio proxy error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/history', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const result = await pool.query(
      `SELECT id, acestep_task_id, status, params, result, error, created_at
       FROM generation_jobs
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
      [req.user!.id]
    );

    res.json({ jobs: result.rows });
  } catch (error) {
    console.error('Get history error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/endpoints', authMiddleware, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const endpoints = await discoverEndpoints();
    res.json({ endpoints });
  } catch (error) {
    console.error('Discover endpoints error:', error);
    res.status(500).json({ error: 'Failed to discover endpoints' });
  }
});

// Model loading status (real-time) - initialized after activeLoadedModel
let modelLoadingStatus: { state: string; model: string; progress?: string; error?: string } = {
  state: 'ready',
  model: '',
};

router.get('/model-status', async (_req, res: Response) => {
  // Check real Gradio health (includes LM info)
  let gradioAlive = false;
  try {
    const r = await fetch(`${config.acestep.apiUrl}/health`, { signal: AbortSignal.timeout(2000) });
    if (r.ok) {
      gradioAlive = true;
      const health = await r.json() as any;
      const data = health?.data || health;
      // The C++ proxy reports its process-wide defaults directly.
      if (data.loaded_model) activeLoadedModel = data.loaded_model;
      if (data.loaded_lm_model !== undefined) {
        activeLmModel = data.loaded_lm_model || '';
      }
      // VRAM optimization flags
      if (data.offload_to_cpu !== undefined) activeOffloadToCpu = data.offload_to_cpu;
      if (data.chunked_ffn !== undefined) activeChunkedFfn = data.chunked_ffn;
      if (data.pinned_memory !== undefined) activePinnedMemory = data.pinned_memory;
    }
  } catch {}

  res.json({
    ...modelLoadingStatus,
    connected: gradioAlive,
    activeModel: activeLoadedModel,
    activeLmModel,
    activeLmBackend,
    offloadToCpu: activeOffloadToCpu,
    chunkedFfn: activeChunkedFfn,
    pinnedMemory: activePinnedMemory,
  });
});

// GPU/System info endpoint - uses nvidia-smi for real data (cached 2s)
let systemInfoCache: { data: any; ts: number } = { data: null, ts: 0 };
router.get('/system-info', async (_req, res: Response) => {
  const now = Date.now();
  if (systemInfoCache.data && now - systemInfoCache.ts < 2000) {
    res.json(systemInfoCache.data);
    return;
  }

  const { execSync } = await import('child_process');
  const os = await import('os');

  let gpu = 'N/A', vram_total = 0, vram_used = 0, gpu_util = 0, gpu_temp = 0;

  try {
    const smi = execSync(
      'nvidia-smi --query-gpu=name,memory.total,memory.used,utilization.gpu,temperature.gpu --format=csv,noheader,nounits',
      { encoding: 'utf-8', timeout: 3000 }
    ).trim();
    const parts = smi.split(',').map(s => s.trim());
    gpu = parts[0] || 'NVIDIA GPU';
    vram_total = Math.round(parseInt(parts[1] || '0') / 1024 * 10) / 10; // MiB to GB
    vram_used = Math.round(parseInt(parts[2] || '0') / 1024 * 10) / 10;
    gpu_util = parseInt(parts[3] || '0');
    gpu_temp = parseInt(parts[4] || '0');
  } catch {}

  const totalMem = Math.round(os.totalmem() / 1024 / 1024 / 1024 * 10) / 10;
  const freeMem = Math.round(os.freemem() / 1024 / 1024 / 1024 * 10) / 10;
  const usedMem = Math.round((totalMem - freeMem) * 10) / 10;
  const cpus = os.cpus();
  const cpuCount = cpus.length;
  const cpuLoad = cpus.reduce((sum, cpu) => {
    const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
    return sum + (1 - cpu.times.idle / total);
  }, 0) / cpuCount * 100;

  const data = {
    gpu, vram_total, vram_used, gpu_util, gpu_temp,
    ram_total: totalMem, ram_used: usedMem,
    cpu_cores: cpuCount, cpu_util: Math.round(cpuLoad),
  };
  systemInfoCache = { data, ts: now };
  res.json(data);
});

// Cached display state; `/health` remains authoritative.
let activeLoadedModel = '';
let activeLmModel = '';
const activeLmBackend = 'cpp';
let activeOffloadToCpu: boolean = false;
let activeChunkedFfn: number = 2;
let activePinnedMemory: boolean = false;
let modelSwitchVersion = 0;

interface ProxyModelInventory {
  models: Array<{ name: string; is_active?: boolean; is_loaded?: boolean }>;
  default_model?: string | null;
  lm_models: Array<{ name: string; is_active?: boolean; is_loaded?: boolean }>;
  loaded_lm_model?: string | null;
  llm_initialized?: boolean;
}

async function fetchModelInventory(): Promise<ProxyModelInventory> {
  const apiRes = await fetch(`${config.acestep.apiUrl}/v1/models`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!apiRes.ok) {
    const detail = await apiRes.text().catch(() => '');
    console.error(`[Models] Proxy inventory failed: ${apiRes.status} ${detail}`);
    throw new Error(`Proxy model inventory failed (${apiRes.status})`);
  }
  const payload = await apiRes.json() as any;
  const raw = payload?.data || payload;
  return {
    models: Array.isArray(raw?.models) ? raw.models : [],
    default_model: typeof raw?.default_model === 'string' ? raw.default_model : null,
    lm_models: Array.isArray(raw?.lm_models) ? raw.lm_models : [],
    loaded_lm_model: typeof raw?.loaded_lm_model === 'string' ? raw.loaded_lm_model : null,
    llm_initialized: raw?.llm_initialized === true,
  };
}

router.post('/switch-model', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  const { model, lmModel, initLlm } = req.body;
  if (!model) {
    res.status(400).json({ error: 'model required' });
    return;
  }

  const ACESTEP_API = config.acestep.apiUrl;
  const switchVersion = ++modelSwitchVersion;

  modelLoadingStatus = { state: 'loading', model };
  console.log(`[Model] Selecting defaults: DiT=${model}, LM=${lmModel || 'disabled'}`);

  try {
    const inventory = await fetchModelInventory();
    if (!inventory.models.some(item => item.name === model)) {
      if (switchVersion === modelSwitchVersion) {
        modelLoadingStatus = { state: 'error', model, error: 'Unknown model' };
      }
      res.status(400).json({ error: 'Unknown model' });
      return;
    }
    if (lmModel && !inventory.lm_models.some(item => item.name === lmModel)) {
      if (switchVersion === modelSwitchVersion) {
        modelLoadingStatus = { state: 'error', model, error: 'Unknown LM model' };
      }
      res.status(400).json({ error: 'Unknown LM model' });
      return;
    }

    // This updates defaults for future submissions; queued tasks retain their snapshot.
    const initRes = await fetch(`${ACESTEP_API}/v1/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        init_llm: typeof initLlm === 'boolean' ? initLlm : !!lmModel,
        lm_model_path: lmModel || undefined,
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!initRes.ok) {
      const errText = await initRes.text().catch(() => '');
      console.error(`[Model] /v1/init failed: ${initRes.status} ${errText}`);
      if (switchVersion === modelSwitchVersion) {
        modelLoadingStatus = { state: 'error', model, error: errText || `HTTP ${initRes.status}` };
      }
      res.status(500).json({ error: `Model switch failed: ${errText || initRes.status}` });
      return;
    }

    const result = await initRes.json() as any;
    console.log(`[Model] Switch result:`, JSON.stringify(result));

    // Check for error in response body (Gradio returns 200 with error in JSON)
    if (result?.code && result.code >= 400) {
      console.error(`[Model] Switch failed (API error):`, result.error);
      if (switchVersion === modelSwitchVersion) {
        modelLoadingStatus = { state: 'error', model, error: result.error || 'Unknown error' };
      }
      res.status(500).json({ error: `Model switch failed: ${result.error}` });
      return;
    }

    if (switchVersion === modelSwitchVersion) {
      activeLoadedModel = result?.data?.loaded_model || model;
      activeLmModel = result?.data?.loaded_lm_model || '';
      console.log(`[Model] Active defaults: DiT=${activeLoadedModel}, LM=${activeLmModel || 'disabled'}`);
      modelLoadingStatus = { state: 'ready', model };
    }

    console.log(`[Model] Default changed to ${model}; queued work was not modified`);
    res.json({ success: true, model, result: result?.data || result });
  } catch (error: any) {
    console.error(`[Model] Switch failed:`, error);
    if (switchVersion === modelSwitchVersion) {
      modelLoadingStatus = { state: 'error', model, error: error.message };
    }
    res.status(500).json({ error: `Model switch failed: ${error.message}` });
  }
});

router.get('/models', async (_req, res: Response) => {
  try {
    const inventory = await fetchModelInventory();
    res.json({
      models: inventory.models.map((model) => ({
            name: model.name,
            is_active: model.is_active ?? model.name === inventory.default_model,
            is_preloaded: model.is_loaded !== false,
          })),
      default_model: inventory.default_model || null,
      lm_models: inventory.lm_models.map((model) => ({
        name: model.name,
        is_active: model.is_active ?? model.name === inventory.loaded_lm_model,
        is_preloaded: model.is_loaded !== false,
      })),
      loaded_lm_model: inventory.loaded_lm_model || null,
      llm_initialized: inventory.llm_initialized === true,
    });
    return;

  } catch (error) {
    console.error('Models error:', error);
    res.status(502).json({ error: 'Model inventory is unavailable' });
  }
});

// GET /api/generate/random-description — Load a random simple description from Gradio
router.get('/random-description', authMiddleware, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const client = await getGradioClient();
    const result = await client.predict('/load_random_simple_description', []);
    const data = result.data as unknown[];
    // Returns [description, instrumental, vocal_language]
    res.json({
      description: data[0] || '',
      instrumental: data[1] || false,
      vocalLanguage: data[2] || 'unknown',
    });
  } catch (error) {
    console.error('Random description error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

router.get('/health', async (_req, res: Response) => {
  try {
    const healthy = await checkSpaceHealth();
    res.json({ healthy, aceStepUrl: config.acestep.apiUrl });
  } catch (error) {
    res.json({ healthy: false, aceStepUrl: config.acestep.apiUrl, error: (error as Error).message });
  }
});

router.get('/limits', async (_req, res: Response) => {
  try {
    const { spawn } = await import('child_process');
    const ACESTEP_DIR = process.env.ACESTEP_PATH || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../ACE-Step-1.5');
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    const SCRIPTS_DIR = path.join(__dirname, '../../scripts');
    const LIMITS_SCRIPT = path.join(SCRIPTS_DIR, 'get_limits.py');
    const pythonPath = resolvePythonPath(ACESTEP_DIR);

    const result = await new Promise<{ success: boolean; data?: any; error?: string }>((resolve) => {
      const proc = spawn(pythonPath, [LIMITS_SCRIPT], {
        cwd: ACESTEP_DIR,
        env: {
          ...process.env,
          ACESTEP_PATH: ACESTEP_DIR,
        },
      });

      let stdout = '';
      let stderr = '';

      proc.stdout.on('data', (data) => { stdout += data.toString(); });
      proc.stderr.on('data', (data) => { stderr += data.toString(); });

      proc.on('close', (code) => {
        if (code === 0 && stdout) {
          try {
            const parsed = JSON.parse(stdout);
            resolve({ success: true, data: parsed });
          } catch {
            resolve({ success: false, error: 'Failed to parse limits result' });
          }
        } else {
          resolve({ success: false, error: stderr || 'Failed to read limits' });
        }
      });

      proc.on('error', (err) => {
        resolve({ success: false, error: err.message });
      });
    });

    if (result.success && result.data) {
      res.json(result.data);
    } else {
      res.status(500).json({ error: result.error || 'Failed to load limits' });
    }
  } catch (error) {
    console.error('Limits error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

router.get('/debug/:taskId', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const rawResponse = getJobRawResponse(req.params.taskId);
    if (!rawResponse) {
      res.status(404).json({ error: 'Job not found or no raw response available' });
      return;
    }
    res.json({ rawResponse });
  } catch (error) {
    res.status(500).json({ error: (error as Error).message });
  }
});

// Create Sample endpoint - LLM generates caption/lyrics/metadata from description (Simple Mode)
router.post('/create-sample', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { query, instrumental, vocalLanguage, lmTemperature, lmTopK, lmTopP } = req.body;

    if (!query) {
      res.status(400).json({ error: 'query (song description) is required' });
      return;
    }

    const { getGradioClient } = await import('../services/gradio-client.js');
    const client = await getGradioClient();

    // CreateSample request
    const result = await client.predict('/create_sample', [
      query,
      instrumental ?? false,
      vocalLanguage || 'en',
      lmTemperature ?? 0.85,
      lmTopK ?? 0,
      lmTopP ?? 0.9,
      false, // constrained_decoding_debug
    ]);

    const data = result.data as any[];
    // Returns 15 values: caption, lyrics, bpm, duration, keyscale, language, language2,
    // timesignature, instrumental, btn_interactive, sample_created, think, is_format_caption, status, mode
    if (!Array.isArray(data) || data.length < 8) {
      res.status(500).json({ error: 'Unexpected response from create_sample' });
      return;
    }

    // Gradio returns either plain values or {__type__: "update", value: ...} objects
    const unwrap = (v: any): any => (v && typeof v === 'object' && '__type__' in v) ? v.value : v;

    const outCaption = unwrap(data[0]) || '';
    const outLyrics = unwrap(data[1]) || '';
    const outBpm = unwrap(data[2]) || 0;
    const outDuration = unwrap(data[3]) || -1;
    const outKeyScale = unwrap(data[4]) || '';
    const outVocalLang = unwrap(data[5]) || 'en';
    const outTimeSig = unwrap(data[7]) || '';
    const outInstrumental = unwrap(data[8]) ?? false;
    const outStatus = unwrap(data[13]) || 'Sample created';

    // CreateSample response ready

    res.json({ caption: outCaption, lyrics: outLyrics, bpm: outBpm, duration: outDuration, keyScale: outKeyScale, vocalLanguage: outVocalLang, timeSignature: outTimeSig, instrumental: outInstrumental, status: outStatus });
  } catch (error) {
    console.error('[CreateSample] Error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

// Format endpoint - uses LLM to enhance style/lyrics
router.post('/format', authMiddleware, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { caption, lyrics, bpm, duration, keyScale, timeSignature, temperature, topK, topP, lmModel, lmBackend, vocalLanguage } = req.body;

    if (!caption && !lyrics) {
      res.status(400).json({ error: 'Caption/style or lyrics is required' });
      return;
    }

    const ACESTEP_API_URL = config.acestep.apiUrl;

    // Build param_obj for the REST API
    const paramObj: Record<string, unknown> = {};
    if (bpm && bpm > 0) paramObj.bpm = bpm;
    if (duration && duration > 0) paramObj.duration = duration;
    if (keyScale) paramObj.key = keyScale;
    if (timeSignature) paramObj.time_signature = timeSignature;

    // Call Gradio format endpoints
    // Named Gradio endpoints: /format_caption, /format_lyrics
    try {
      const { getGradioClient } = await import('../services/gradio-client.js');
      const client = await getGradioClient();
      const gradioArgs = [
        caption,
        lyrics || '',
        (bpm && bpm > 0) ? bpm : 0,
        (duration && duration > 0) ? duration : -1,
        keyScale || '',
        timeSignature || '',
        temperature ?? 0.85,
        topK ?? 0,
        topP ?? 0.9,
        false,
      ];

      // Format caption via named endpoint
      console.log('[Format] Calling Gradio /format_caption...');
      const captionResult = await client.predict('/format_caption', gradioArgs);
      const cd = captionResult.data as any[];

      // Format lyrics via named endpoint if lyrics provided
      let formattedLyrics = lyrics || '';
      if (lyrics && lyrics.trim()) {
        console.log('[Format] Calling Gradio /format_lyrics...');
        const lyricsResult = await client.predict('/format_lyrics', gradioArgs);
        const ld = lyricsResult.data as any[];
        formattedLyrics = ld[0] || lyrics;
      }

      res.json({
        caption: cd[0],
        lyrics: formattedLyrics,
        bpm: cd[1],
        duration: cd[2],
        key_scale: cd[3],
        vocal_language: cd[4],
        time_signature: cd[5],
      });
      return;
    } catch (gradioErr: any) {
      console.error('[Format] Gradio format failed:', gradioErr?.message);
    }

    // Fallback: Python spawn (only reached when Gradio is unreachable)
    const { spawn } = await import('child_process');
    const ACESTEP_DIR = process.env.ACESTEP_PATH || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../ACE-Step-1.5');
    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);
    const SCRIPTS_DIR = path.join(__dirname, '../../scripts');
    const FORMAT_SCRIPT = path.join(SCRIPTS_DIR, 'format_sample.py');
    const pythonPath = resolvePythonPath(ACESTEP_DIR);

    const args = [FORMAT_SCRIPT, '--caption', caption, '--json'];
    if (lyrics) args.push('--lyrics', lyrics);
    if (bpm && bpm > 0) args.push('--bpm', String(bpm));
    if (duration && duration > 0) args.push('--duration', String(duration));
    if (keyScale) args.push('--key-scale', keyScale);
    if (timeSignature) args.push('--time-signature', timeSignature);
    if (temperature !== undefined) args.push('--temperature', String(temperature));
    if (topK && topK > 0) args.push('--top-k', String(topK));
    if (topP !== undefined) args.push('--top-p', String(topP));
    if (lmModel) args.push('--lm-model', lmModel);
    if (lmBackend) args.push('--lm-backend', lmBackend);

    console.log(`[Format] Fallback spawn: ${pythonPath} ${args.join(' ')}`);
    const result = await new Promise<{ success: boolean; data?: any; error?: string }>((resolve) => {
      const proc = spawn(pythonPath, args, {
        cwd: ACESTEP_DIR,
        env: { ...process.env, ACESTEP_PATH: ACESTEP_DIR },
      });

      let stdout = '';
      let stderr = '';

      proc.stdout.on('data', (data) => { stdout += data.toString(); });
      proc.stderr.on('data', (data) => { stderr += data.toString(); });

      proc.on('close', (code) => {
        if (code === 0 && stdout) {
          const lines = stdout.trim().split('\n');
          let jsonStr = '';
          for (let i = lines.length - 1; i >= 0; i--) {
            if (lines[i].startsWith('{')) { jsonStr = lines[i]; break; }
          }
          try {
            const parsed = JSON.parse(jsonStr || stdout);
            resolve({ success: true, data: parsed });
          } catch {
            console.error('[Format] Failed to parse stdout:', stdout.slice(0, 500));
            resolve({ success: false, error: 'Failed to parse format result' });
          }
        } else {
          console.error(`[Format] Process exited with code ${code}`);
          if (stdout) console.error('[Format] stdout:', stdout.slice(0, 1000));
          if (stderr) console.error('[Format] stderr:', stderr.slice(0, 1000));
          resolve({ success: false, error: stderr || stdout || `Format process exited with code ${code}` });
        }
      });

      proc.on('error', (err) => {
        console.error('[Format] Spawn error:', err.message);
        resolve({ success: false, error: err.message });
      });
    });

    if (result.success && result.data) {
      res.json(result.data);
    } else {
      console.error('[Format] Python error:', result.error);
      res.status(500).json({ success: false, error: result.error });
    }
  } catch (error) {
    console.error('[Format] Route error:', error);
    res.status(500).json({ error: (error as Error).message });
  }
});

export default router;
