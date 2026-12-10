import {extractItemCode} from './ocr-code.js?v=20261210-scan';

const SAMPLE_MS = 90;
const STABLE_MS = 100;
const MOTION_LIMIT = 18;
const LARGE_MOTION_LIMIT = 34;
const RETRY_MS = 300;

export function createCamera({video, motionCanvas, ocrCanvas, status, accept, onError, onMode, extract = extractItemCode, assetBase, loadAssets, preview = video.parentElement}) {
  let stream, worker, loading, motionTimer, soundContext;
  let workerSegmentation;
  let opening = false, started = false, skipCode = '';
  let generation = 0, scanning = false, paused = false, ocrBusy = false;
  let lastMotion, motionAnchor, movingSamples = 0, stableSince = 0;
  let motionVersion = 0, armed = true, retryAt = 0;

  let previewAspect, previousGeometry;
  const qualityCanvas = document.createElement('canvas');
  qualityCanvas.width = 192;
  qualityCanvas.height = 128;
  const quality = qualityCanvas.getContext('2d',{willReadFrequently:true});
  function alignPreview() {
    const iw = video.videoWidth, ih = video.videoHeight;
    if (!iw || !ih) return;
    const aspect = iw / ih;
    if (aspect !== previewAspect) {
      previewAspect = aspect;
      preview.style.setProperty('--preview-aspect',String(aspect));
    }

    // The same centered source rectangle is projected onto the contained video and sent to OCR.
    const cropH = Math.floor(Math.min(iw * .68 / 1.5,ih * .84) / 2) * 2;
    if (!cropH) return;
    const cropW = cropH * 1.5;
    const cropX = (iw - cropW) / 2;
    const cropY = (ih - cropH) / 2;
    const {width,height} = video.getBoundingClientRect();
    const scale = Math.min(width / iw,height / ih);
    if (!scale) return;
    const geometry = [width,height,iw,ih];
    if (!previousGeometry || geometry.some((value,i) => value !== previousGeometry[i])) {
      previousGeometry = geometry;
      preview.style.setProperty('--reticle-left',((width - iw * scale) / 2 + cropX * scale)+'px');
      preview.style.setProperty('--reticle-top',((height - ih * scale) / 2 + cropY * scale)+'px');
      preview.style.setProperty('--reticle-width',cropW * scale+'px');
      preview.style.setProperty('--reticle-height',cropH * scale+'px');
    }
    return {cropX,cropY,cropW,cropH};
  }
  video.addEventListener('loadedmetadata',alignPreview);
  video.addEventListener('resize',alignPreview);
  window.addEventListener('resize',alignPreview);
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(alignPreview).observe(preview);

  async function withTimeout(promise,ms,message) {
    let timer;
    try {
      return await Promise.race([promise,new Promise((_,reject) => {
        timer = setTimeout(() => reject(new Error(message)),ms);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function recognizeImage(image,segmentation = '6') {
    const engine = await getWorker();
    try {
      if (workerSegmentation !== segmentation) {
        await engine.setParameters({tessedit_pageseg_mode:segmentation});
        workerSegmentation = segmentation;
      }
      return await withTimeout(engine.recognize(image),12000,'OCRが応答しません。開始ボタンでもう一度試してください');
    } catch (error) {
      if (worker === engine) {
        worker = null;
        Promise.resolve(engine.terminate()).catch(() => {});
      }
      throw error;
    }
  }

  function resetDetection() {
    lastMotion = motionAnchor = null;
    stableSince = movingSamples = retryAt = 0;
    motionVersion++;
  }

  function stop() {
    generation++;
    started = false;
    scanning = paused = false;
    clearInterval(motionTimer);
    resetDetection();
    if (stream) stream.getTracks().forEach(track => track.stop());
    stream = null;
    video.srcObject = null;
    preview.style.removeProperty('--reticle-width');
    previousGeometry = null;
    onMode('off');
  }

  async function getWorker() {
    if (worker) return worker;
    if (!loading) {
      const base = assetBase;
      loading = (async () => {
        let timer;
        let created;
        let expired = false;
        const init = async () => {
          if (!window.Tesseract) throw new Error('OCRライブラリが見つかりません');
          const assets = loadAssets ? await loadAssets() : null;
          if (expired) return;
          created = await window.Tesseract.createWorker('eng', 1, {
            ...(assets ? {workerPath:assets.workerPath, corePath:assets.corePath, langPath:assets.langPath, workerBlobURL:false}
              : {workerPath:base+'worker.min.js', corePath:base, langPath:base, workerBlobURL:false}),
            cacheMethod:'none',
          });
          if (expired) {
            await created.terminate();
            return;
          }
          await created.setParameters({
            tessedit_char_whitelist:'0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',
            preserve_interword_spaces:'1', tessedit_pageseg_mode:'6',
          });
          workerSegmentation = '6';
          return created;
        };
        try {
          worker = await Promise.race([init(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('OCRの読み込みがタイムアウトしました')), 20000);
          })]);
          return worker;
        } catch (error) {
          expired = true;
          if (created) await created.terminate();
          throw error;
        } finally {
          clearTimeout(timer);
        }
      })();
    }
    try {
      return await loading;
    } finally {
      loading = null;
    }
  }

  async function start() {
    if (started || opening) return;
    started = opening = true;
    skipCode = '';
    const session = ++generation;
    onMode('loading');
    status('カメラを起動しています…');
    try {
      const policy = document.permissionsPolicy || document.featurePolicy;
      if (policy?.allowsFeature('camera') === false) {
        throw new Error('このページの権限ポリシーがカメラを制限しています。OCRはダミー画像で確認できます');
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('このブラウザではカメラを使用できません');
      try {
        const Audio = window.AudioContext || window.webkitAudioContext;
        if (Audio) {
          soundContext = soundContext || new Audio();
          soundContext.resume().catch(() => {});
        }
      } catch {}
      const opened = await navigator.mediaDevices.getUserMedia({
        audio:false, video:{facingMode:{ideal:'environment'}, width:{ideal:1280}, height:{ideal:720}},
      });
      opening = false;
      if (session !== generation) {
        opened.getTracks().forEach(track => track.stop());
        return;
      }
      stream = opened;
      video.srcObject = stream;
      for (const track of stream.getVideoTracks()) track.addEventListener('ended',() => {
        if (session === generation) {
          stop();
          status('カメラが停止しました。開始ボタンから再開してください');
        }
      },{once:true});
      await withTimeout(video.play(),8000,'カメラ映像を開始できませんでした');
      alignPreview();
      if (session !== generation) return;
      status('OCRを準備しています…');
      await getWorker();
      if (session !== generation) return;
      scanning = armed = true;
      paused = false;
      resetDetection();
      onMode('running');
      status('タグの上下2段を枠内に合わせてください');
      motionTimer = setInterval(checkMotion,SAMPLE_MS);
    } catch (error) {
      opening = false;
      if (session !== generation) return;
      stop();
      onError('カメラ起動エラー：' + error.message);
    }
  }

  function resume(message) {
    if (!scanning) return;
    resetDetection();
    armed = true;
    paused = false;
    const session = generation;
    if (video.paused) video.play().catch(error => {
      if (session === generation) { stop(); onError('カメラを再開できませんでした：'+error.message); }
    });
    onMode('running');
    status(message);
  }

  function pause() {
    if (!scanning) return;
    if (paused) { resume('読み取りを再開しました'); return; }
    paused = true;
    resetDetection();
    onMode('paused');
    status('OCR一時停止中');
  }

  function rearm() {
    skipCode = '';
    resume('再スキャン待機中');
  }

  function afterEdit(previous) {
    if (!scanning) return;
    skipCode = previous;
    resetDetection();
    armed = true;
    if (!paused) resume('次のタグを読み取れます');
  }

  function afterDelete() {
    skipCode = '';
    if (!scanning) return;
    if (paused) {
      resetDetection();
      armed = true;
    } else resume('削除した品番をもう一度読み取れます');
  }

  function beep(){try{if(!soundContext)soundContext=new (window.AudioContext||window.webkitAudioContext)();soundContext.resume();const osc=soundContext.createOscillator(),gain=soundContext.createGain();osc.type='sine';osc.frequency.value=960;gain.gain.setValueAtTime(.12,soundContext.currentTime);gain.gain.exponentialRampToValueAtTime(.001,soundContext.currentTime+.12);osc.connect(gain);gain.connect(soundContext.destination);osc.start();osc.stop(soundContext.currentTime+.13);}catch(e){}if(navigator.vibrate)navigator.vibrate(80);}
  function motionDifference(current, previous) {
    if (!previous) return 0;
    let brightness = 0;
    for (let i = 0; i < current.length; i++) brightness += current[i] - previous[i];
    brightness /= current.length;
    let difference = 0;
    for (let i = 0; i < current.length; i++) difference += Math.abs(current[i] - previous[i] - brightness);
    return difference / current.length;
  }

  function checkMotion() {
    if (!scanning || paused || video.readyState < 2) return;
    const region = alignPreview();
    if (!region) return;
    const {cropX,cropY,cropW,cropH} = region;
    const w = 48, h = 32;
    if (motionCanvas.width !== w || motionCanvas.height !== h) {
      motionCanvas.width = w;
      motionCanvas.height = h;
    }
    const ctx = motionCanvas.getContext('2d',{willReadFrequently:true});
    ctx.drawImage(video,cropX,cropY,cropW,cropH,0,0,w,h);
    const rgba = ctx.getImageData(0,0,w,h).data;
    const sample = new Uint8Array(w*h);
    for (let i = 0; i < sample.length; i++) sample[i] = (rgba[i*4]*3 + rgba[i*4+1]*6 + rgba[i*4+2])/10;

    const frameChange = motionDifference(sample,lastMotion);
    lastMotion = sample;
    const severe = frameChange >= LARGE_MOTION_LIMIT;
    const moving = frameChange >= MOTION_LIMIT || (!armed && motionDifference(sample,motionAnchor) >= 20);
    movingSamples = moving ? movingSamples + 1 : 0;
    if (moving) stableSince = 0;
    if (severe && ocrBusy) motionVersion++;
    if (!armed && (severe || movingSamples >= 2)) {
      skipCode = '';
      armed = true;
      status('次のタグを枠内に合わせてください');
    }
    if (!armed || ocrBusy || moving) return;
    const now = Date.now();
    if (!stableSince) stableSince = now;
    if (now - stableSince >= STABLE_MS && now >= retryAt) {
      motionAnchor = sample;
      recognizeFrame();
    }
  }

  function captureCrop() {
    const region = alignPreview();
    if (!region) return false;
    const {cropX,cropY,cropW,cropH} = region;
    ocrCanvas.width = 1800;
    ocrCanvas.height = Math.round(cropH*ocrCanvas.width/cropW);
    const ctx = ocrCanvas.getContext('2d',{willReadFrequently:true});
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(video,cropX,cropY,cropW,cropH,0,0,ocrCanvas.width,ocrCanvas.height);
    quality.drawImage(ocrCanvas,0,0,qualityCanvas.width,qualityCanvas.height);
    const {width,height} = qualityCanvas;
    const pixels = quality.getImageData(0,0,width,height).data;
    let edges = 0;
    const luma = i => (pixels[i]*3+pixels[i+1]*6+pixels[i+2])/10;
    for (let y=1;y<height;y++) for (let x=1;x<width;x++) {
      const i = (y*width+x)*4;
      const center = luma(i);
      if (Math.abs(center-luma(i-4)) >= 24 || Math.abs(center-luma(i-width*4)) >= 24) edges++;
    }
    return edges >= 24;
  }

  function encodeCrop() {
    return withTimeout(new Promise((resolve,reject) => {
      ocrCanvas.toBlob(blob => blob ? resolve(blob) : reject(Error('OCR画像生成失敗')),'image/jpeg',.90);
    }),3000,'OCR画像の生成に時間がかかっています');
  }

  function improveCropContrast() {
    const ctx = ocrCanvas.getContext('2d');
    const frame = ctx.getImageData(0,0,ocrCanvas.width,ocrCanvas.height);
    const pixels = frame.data;
    for (let i=0;i<pixels.length;i+=4) {
      const gray = (pixels[i]*3+pixels[i+1]*6+pixels[i+2])/10;
      const contrast = (gray-128)*1.5+128;
      pixels[i] = pixels[i+1] = pixels[i+2] = contrast;
    }
    ctx.putImageData(frame,0,0);
  }

  async function recognizeFrame() {
    if (ocrBusy || !scanning || paused || !armed) return;
    ocrBusy = true;
    const version = motionVersion;
    const current = () => scanning && !paused && version === motionVersion && armed;
    try {
      if (!captureCrop()) {
        retryAt = Date.now()+RETRY_MS;
        return;
      }
      const first = await encodeCrop();
      if (!current()) return;
      const recognition = await recognizeImage(first);
      if (!current()) return;
      let code = extract(recognition.data.text || '');
      if (!code) {
        improveCropContrast();
        const second = await encodeCrop();
        if (!current()) return;
        const retry = await recognizeImage(second,'11');
        if (!current()) return;
        code = extract(retry.data.text || '');
      }
      if (code && code === skipCode) { armed = false; return; }
      if (!code) {
        retryAt = Date.now() + RETRY_MS;
        return;
      }
      armed = false;
      if (accept(code)) {
        status('読み取り成功：' + code + '。次のタグへ移動してください');
        beep();
      }
    } catch (error) {
      if (current()) {
        stop();
        onError('OCRエラー：' + error.message);
      }
    } finally {
      ocrBusy = false;
    }
  }

  async function recognizeTestImage(image) {
    if (ocrBusy || started) throw new Error('カメラを終了してから試してください');
    ocrBusy = true;
    try { return (await recognizeImage(image)).data.text; }
    finally { ocrBusy = false; }
  }

  return {start, stop, pause, rearm, afterEdit, afterDelete, recognizeTestImage};
}
