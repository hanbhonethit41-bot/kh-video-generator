require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MODEL_ENDPOINTS = {
  'OmniFlash 1.2': 'fal-ai/minimax/video-01',
  'CinemaPro V3': 'fal-ai/kling-video/v1.6/standard/text-to-video',
  'Gemini Omni 1.2 Flash': 'fal-ai/minimax/video-01',
  'AnimeMotionX': 'fal-ai/luma-dream-machine',
  'Veo 3.1': 'fal-ai/veo3'
};

// In-memory store for payment configurations & generated videos
const paymentRecords = [];
const generatedVideosStore = new Map();

function resolveModelEndpoint(modelName, customEndpoint) {
  if (customEndpoint && String(customEndpoint).trim()) {
    return String(customEndpoint).trim().replace(/^https?:\/\/(queue\.fal\.run|fal\.run)\//i, '');
  }
  if (MODEL_ENDPOINTS[modelName]) {
    return MODEL_ENDPOINTS[modelName];
  }
  if (String(modelName || '').includes('/')) {
    return String(modelName).trim();
  }
  return 'fal-ai/minimax/video-01';
}

// Handles standard durations (8s-30s) and extend options (Extend +40, +50, +60, +120)
function parseDurationSeconds(durationValue, baseSeconds = 0) {
  const str = String(durationValue || '10s').trim();
  const extendMatch = str.match(/extend\s*\+\s*(\d+)/i);
  if (extendMatch) {
    const addedSec = parseInt(extendMatch[1], 10) || 0;
    const totalSec = (Number(baseSeconds) || 0) + addedSec;
    return {
      isExtend: true,
      addedSeconds: addedSec,
      seconds: totalSec,
      label: `${str} (${totalSec}s)`
    };
  }

  const secMatch = str.match(/(\d+)/);
  const sec = secMatch ? parseInt(secMatch[1], 10) : 10;
  return {
    isExtend: false,
    addedSeconds: 0,
    seconds: sec,
    label: `${sec}s`
  };
}

function classifyDetailedError(rawMessage = '', statusCode = 500) {
  const raw = String(rawMessage || '');
  const lower = raw.toLowerCase();

  if (
    lower.includes('exhausted balance') ||
    lower.includes('out of credits') ||
    lower.includes('no credits') ||
    lower.includes('zero balance') ||
    lower.includes('credit balance is 0') ||
    lower.includes('user is locked')
  ) {
    return {
      type: 'no_credit',
      code: `ERR_NO_CREDIT_${statusCode}`,
      title: 'Credit မရှိပါ (No Credits / Balance Exhausted)',
      message: `အသေးစိတ် Error [${statusCode}]: ${raw || 'Credit balance is 0 or exhausted.'}`
    };
  }

  if (
    lower.includes('insufficient') ||
    lower.includes('not enough credits') ||
    lower.includes('exceeds balance') ||
    lower.includes('quota')
  ) {
    return {
      type: 'insufficient_credit',
      code: `ERR_INSUFFICIENT_CREDIT_${statusCode}`,
      title: 'Credit မလုံလောက်ပါ (Insufficient Credits)',
      message: `အသေးစိတ် Error [${statusCode}]: ${raw || 'Not enough credits for selected duration/resolution.'}`
    };
  }

  if (
    lower.includes('violat') ||
    lower.includes('violent') ||
    lower.includes('violence') ||
    lower.includes('nsfw') ||
    lower.includes('safety') ||
    lower.includes('policy') ||
    lower.includes('harmful') ||
    lower.includes('moderated') ||
    lower.includes('content_policy')
  ) {
    return {
      type: 'violent',
      code: `ERR_VIOLENT_POLICY_${statusCode}`,
      title: 'Violent / Safety Policy ပိတ်ပင်ချက်',
      message: `အသေးစိတ် Error [${statusCode}]: ${raw || 'Prompt violates violent or safety policy.'}`
    };
  }

  return {
    type: 'script_error',
    code: `ERR_API_SCRIPT_${statusCode}`,
    title: 'Script / API Error အသေးစိတ်',
    message: `အသေးစိတ် Error [${statusCode}]: ${raw || 'Unknown server or API error.'}`
  };
}

// Payment setup & credit activation route
app.post('/api/payment/activate', (req, res) => {
  const { method, accountOrWallet, holderOrNetwork, paymentLink, amount, creditsToAdd, currentCredits } = req.body;

  if (!method) {
    return res.status(400).json({
      success: false,
      notification: {
        type: 'script_error',
        code: 'ERR_PAYMENT_METHOD_400',
        title: 'Payment Method Required',
        message: 'အသေးစိတ် Error [400]: Payment method ရွေးချယ်ရန် လိုအပ်ပါသည်။'
      }
    });
  }

  const addCrd = Math.max(0, parseInt(creditsToAdd, 10) || 0);
  const prevCrd = Math.max(0, Number(currentCredits) || 0);
  const newBalance = prevCrd + addCrd;

  const record = {
    id: `pay_${Date.now()}`,
    method: String(method),
    accountOrWallet: String(accountOrWallet || '').trim(),
    holderOrNetwork: String(holderOrNetwork || '').trim(),
    paymentLink: String(paymentLink || '').trim(),
    amount: String(amount || '').trim(),
    creditsAdded: addCrd,
    createdAt: new Date().toISOString()
  };

  paymentRecords.unshift(record);

  return res.json({
    success: true,
    payment: record,
    balance: newBalance
  });
});

app.get('/api/payment/records', (req, res) => {
  return res.json({ success: true, records: paymentRecords });
});

app.post('/api/generate-video', async (req, res) => {
  try {
    const {
      prompt,
      model,
      customModelEndpoint,
      aspectRatio,
      resolution,
      duration,
      baseDurationSeconds,
      currentCredits
    } = req.body;

    if (!prompt || !prompt.trim()) {
      return res.status(400).json({
        success: false,
        notification: {
          type: 'script_error',
          code: 'ERR_EMPTY_PROMPT_400',
          title: 'Prompt လိုအပ်ပါသည်',
          message: 'အသေးစိတ် Error [400]: Video Prompt ကွက်လပ် ဖြစ်နေပါသည်။ Prompt ရိုက်ထည့်ပါ။'
        }
      });
    }

    const numericCredits = Number(currentCredits ?? 0);
    if (!Number.isFinite(numericCredits) || numericCredits <= 0) {
      return res.status(402).json({
        success: false,
        notification: {
          type: 'no_credit',
          code: 'ERR_ZERO_CREDIT_402',
          title: 'Credit မရှိပါ (0 Credits)',
          message: 'အသေးစိတ် Error [402]: လက်ရှိ Credit Balance မှာ 0 ဖြစ်နေပါသည်။ Payment မှတစ်ဆင့် Credit ထည့်သွင်းပါ။'
        }
      });
    }

    const durInfo = parseDurationSeconds(duration, baseDurationSeconds);
    const requiredCredits = Math.max(10, Math.ceil((durInfo.isExtend ? durInfo.addedSeconds : durInfo.seconds) * 1.5));

    if (numericCredits < requiredCredits) {
      return res.status(402).json({
        success: false,
        notification: {
          type: 'insufficient_credit',
          code: 'ERR_INSUFFICIENT_CREDIT_402',
          title: 'Credit မလုံလောက်ပါ (Insufficient Credits)',
          message: `အသေးစိတ် Error [402]: ${durInfo.label} အတွက် Credit ${requiredCredits} လိုအပ်ပြီး လက်ရှိတွင် ${numericCredits} Credits သာ ရှိပါသည်။`
        }
      });
    }

    const falKey = process.env.FAL_KEY;
    const endpoint = resolveModelEndpoint(model, customModelEndpoint);

    if (!falKey || falKey === 'your_fal_ai_api_key_here') {
      await sleep(1200);
      const localSample = path.join(__dirname, 'public', 'sample.mp4');
      const fallbackUrl = fs.existsSync(localSample)
        ? '/sample.mp4'
        : 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4';

      const videoObj = {
        id: `vid_${Date.now()}`,
        title: prompt.trim().slice(0, 45),
        aspectRatio: aspectRatio || '9:16',
        resolution: resolution || '1080p Full HD',
        duration: durInfo.label,
        durationSeconds: durInfo.seconds,
        isExtend: durInfo.isExtend,
        addedSeconds: durInfo.addedSeconds,
        model: model || 'OmniFlash 1.2',
        endpoint,
        createdAt: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
        videoUrl: fallbackUrl
      };

      generatedVideosStore.set(videoObj.id, videoObj);

      return res.json({
        success: true,
        mode: 'demo',
        cost: requiredCredits,
        video: videoObj
      });
    }

    const submitRes = await fetch(`https://queue.fal.run/${endpoint}`, {
      method: 'POST',
      headers: {
        'Authorization': `Key ${falKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        prompt: prompt.trim(),
        aspect_ratio: aspectRatio || '9:16',
        duration: `${durInfo.seconds}s`
      })
    });

    if (!submitRes.ok) {
      const errText = await submitRes.text();
      const info = classifyDetailedError(errText, submitRes.status);
      return res.status(submitRes.status).json({
        success: false,
        notification: info
      });
    }

    const { request_id } = await submitRes.json();

    let videoUrl = null;
    for (let attempt = 0; attempt < 60; attempt++) {
      await sleep(4000);

      const statusRes = await fetch(`https://queue.fal.run/${endpoint}/requests/${request_id}/status`, {
        headers: { 'Authorization': `Key ${falKey}` }
      });
      const statusData = await statusRes.json();

      if (statusData.status === 'COMPLETED') {
        const resultRes = await fetch(`https://queue.fal.run/${endpoint}/requests/${request_id}`, {
          headers: { 'Authorization': `Key ${falKey}` }
        });
        const resultData = await resultRes.json();
        videoUrl = resultData?.video?.url || resultData?.data?.video?.url || resultData?.output?.video?.url;
        break;
      }

      if (statusData.status === 'FAILED') {
        const failDetail = statusData?.error || JSON.stringify(statusData);
        const info = classifyDetailedError(failDetail, 500);
        return res.status(500).json({
          success: false,
          notification: info
        });
      }
    }

    if (!videoUrl) {
      return res.status(504).json({
        success: false,
        notification: {
          type: 'script_error',
          code: 'ERR_RENDER_TIMEOUT_504',
          title: 'Render Timeout Error (504)',
          message: `အသေးစိတ် Error [504]: Model (${endpoint}) မှ ${durInfo.label} ဗီဒီယို Render ကြာမြင့်နေပါသည်။`
        }
      });
    }

    const videoObj = {
      id: request_id,
      title: prompt.trim().slice(0, 45),
      aspectRatio: aspectRatio || '9:16',
      resolution: resolution || '1080p Full HD',
      duration: durInfo.label,
      durationSeconds: durInfo.seconds,
      isExtend: durInfo.isExtend,
      addedSeconds: durInfo.addedSeconds,
      model: model || 'OmniFlash 1.2',
      endpoint,
      createdAt: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
      videoUrl
    };

    generatedVideosStore.set(videoObj.id, videoObj);

    return res.json({
      success: true,
      mode: 'live',
      cost: requiredCredits,
      video: videoObj
    });
  } catch (error) {
    console.error('Server Script Error:', error);
    return res.status(500).json({
      success: false,
      notification: {
        type: 'script_error',
        code: 'ERR_SERVER_EXCEPTION_500',
        title: 'Server Script Exception',
        message: `အသေးစိတ် Error [500]: ${error?.message || 'Unexpected server error occurred.'}`
      }
    });
  }
});

// Delete video record route
app.delete('/api/videos/:id', (req, res) => {
  const { id } = req.params;
  const existed = generatedVideosStore.delete(id);
  return res.json({ success: true, deletedId: id, existed });
});

app.get('/api/download', async (req, res) => {
  const { url, filename } = req.query;
  const safeName = (filename || 'KH_AI_Video.mp4').replace(/[^a-zA-Z0-9._-]/g, '_');

  if (!url || url === '/sample.mp4') {
    const localSample = path.join(__dirname, 'public', 'sample.mp4');
    if (fs.existsSync(localSample)) {
      return res.download(localSample, safeName);
    }
    return res.status(404).send('sample.mp4 not found in public folder');
  }

  try {
    const response = await fetch(url);
    if (!response.ok || !response.body) {
      return res.redirect(url);
    }

    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);

    const arrayBuffer = await response.arrayBuffer();
    res.send(Buffer.from(arrayBuffer));
  } catch (err) {
    return res.redirect(url);
  }
});

app.listen(PORT, () => {
  console.log(`KH Content Video Generator running on http://localhost:${PORT}`);
});