// Only request the URL provided with this row. No proxy, cookies or referrer.
window.RxFiles = (() => {
  const limit = 30 * 1024 * 1024;
  const pdfRoot = new URL('./vendor/pdfjs/', document.baseURI).href;
  const hostPlatforms = [
    ['meituan.net', '美团'], ['jdcloud-oss.com', '京东'], ['hospf.com', '下单屏']
  ];

  function parse(raw) {
    try {
      const url = new URL(raw);
      if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url;
    } catch {}
    return null;
  }
  function platform(label, url) {
    if (/淘宝|饿了么/.test(label)) return '淘宝闪购';
    for (const [, name] of hostPlatforms) if (label.includes(name)) return name;
    const host = parse(url)?.hostname || '';
    if (host.includes('newretail') && host.endsWith('.aliyuncs.com')) return '淘宝闪购';
    return hostPlatforms.find(([domain]) => host === domain || host.endsWith('.' + domain))?.[1] || '其他';
  }
  function expired(row) {
    const time = Number(parse(row.imageUrl)?.searchParams.get('Expires'));
    return (time > 0 && time * 1000 <= Date.now()) || /已过期/.test(row.linkState || '');
  }
  // A fetch timeout does not bound dynamic imports, worker startup or page rendering.
  function timed(promise, ms, reason, onTimeout) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(Error(reason));
        onTimeout?.();
      }, ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  let engine;
  let attempt = 0;
  async function startEngine() {
    const suffix = '?v=5.4.624' + (attempt++ ? '&retry=' + attempt : '');
    const workerPath = pdfRoot + 'pdf.worker.js' + suffix;
    const lib = await timed(import(pdfRoot + 'pdf.js' + suffix), 12000, 'PDF 组件下载超时');
    lib.GlobalWorkerOptions.workerSrc = workerPath;
    let worker = new lib.PDFWorker();
    try {
      await timed(worker.promise, 5500, 'PDF 组件启动超时');
    } catch {
      // Embedded browsers sometimes never complete the worker handshake.
      worker.destroy();
      await timed(import(workerPath + '&inline=1'), 10000, '兼容模式加载超时');
      worker = new lib.PDFWorker();
      await timed(worker.promise, 3000, '兼容模式启动超时');
    }
    return {lib, worker};
  }
  function prepare() {
    if (!engine) engine = startEngine().catch(err => {
      engine = null;
      throw Error(err.message?.includes('超时') ? err.message : '无法启动 PDF 组件，请重试或用新版 Chrome、Edge 打开');
    });
    return engine;
  }
  function warm() { prepare().catch(() => {}); }

  async function read(row, signal) {
    if (row.local) return row.local;
    if (expired(row)) throw Error('链接已过期，请重新取图或选择本地文件');
    const url = parse(row.imageUrl);
    if (!url) throw Error('缺少有效链接，请选择本地文件');
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, {once:true});
    const timer = setTimeout(abort, 15000);
    try {
      const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer',
        cache: 'no-store', signal: controller.signal });
      if ([401,403].includes(res.status)) throw Error('访问被拒绝，链接可能已失效，请重新取图');
      if (!res.ok) throw Error('文件请求失败（HTTP ' + res.status + '）');
      if (Number(res.headers.get('Content-Length')) > limit) throw Error('文件超过 30 MB');
      return await res.blob();
    } catch (err) {
      if (err.name === 'AbortError') throw Error('下载超时，请重试');
      if (err instanceof TypeError) {
        const blocked = Error('跨域或网络限制，请打开原件后选择本地文件');
        blocked.displayOnly = true;
        throw blocked;
      }
      throw err;
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  // Display only. Never read pixels or use a proxy for an opaque image.
  async function displayImage(row, signal) {
    const url = parse(row.imageUrl);
    if (!url || row.local || expired(row) || signal.aborted) return null;
    const img = new Image();
    img.referrerPolicy = 'no-referrer';
    img.alt = '处方原图';
    const cancel = () => img.removeAttribute('src');
    signal.addEventListener('abort', cancel, {once:true});
    try {
      img.src = url.href;
      await timed(img.decode(), 12000, '原图加载超时', cancel);
      const {naturalWidth:w, naturalHeight:h} = img;
      if (signal.aborted || !w || !h || w*h > 24000000 || Math.max(w,h) > 12000) return null;
      return img;
    } catch { return null; }
    finally { signal.removeEventListener('abort', cancel); }
  }

  function canvas(width, height) {
    if (!width || !height || width * height > 24000000 || Math.max(width, height) > 12000)
      throw Error('页面尺寸异常，请缩小后重新导入');
    const c = document.createElement('canvas');
    c.width = Math.ceil(width);
    c.height = Math.ceil(height);
    return c;
  }
  async function open(blob, progress = () => {}) {
    if (!blob.size || blob.size > limit) throw Error('文件为空或超过 30 MB');
    const bytes = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
    const head = String.fromCharCode(...bytes);
    if (head.includes('%PDF-')) {
      progress('正在加载 PDF 预览组件…', true);
      const {lib, worker} = await prepare();
      progress('正在解析 PDF…', true);
      const task = lib.getDocument({ worker, data: new Uint8Array(await blob.arrayBuffer()),
        cMapUrl: pdfRoot + 'cmaps/', cMapPacked: true, standardFontDataUrl: pdfRoot + 'standard_fonts/',
        wasmUrl: pdfRoot + 'wasm/', isEvalSupported: false, enableXfa: false, stopAtErrors: true });
      let doc;
      try {
        doc = await timed(task.promise, 12000, 'PDF 解析超时');
        if (doc.numPages > 30) throw Error('页数超过 30，请拆分 PDF');
      } catch (err) {
        task.destroy().catch(() => {});
        if (err.message === 'PDF 解析超时') {
          engine = null;
          worker.destroy();
          throw err;
        }
        if (err.name === 'PasswordException') throw Error('PDF 有密码，请先解锁');
        if (err.message.includes('页数超过')) throw err;
        throw Error('无法读取 PDF，请检查文件是否完整');
      }
      return {
        type: 'PDF', count: doc.numPages, close: () => doc.destroy().catch(() => {}),
        async page(n) {
          const page = await timed(doc.getPage(n), 10000, 'PDF 页面读取超时');
          try {
            const {width, height} = page.getViewport({ scale: 1 });
            const viewport = page.getViewport({ scale: Math.min(2.5, 3600 / Math.max(width, height)) });
            const c = canvas(viewport.width, viewport.height);
            const render = page.render({ canvasContext: c.getContext('2d'), viewport });
            await timed(render.promise, 15000, 'PDF 渲染超时', () => render.cancel());
            return c;
          } catch (err) { if (err.message === 'PDF 渲染超时') throw err; throw Error('PDF 第 ' + n + ' 页渲染失败，请检查原文件'); }
          finally { page.cleanup(); }
        }
      };
    }
    if (!(head.startsWith('\x89PNG') || head.startsWith('\xff\xd8\xff') ||
          (head.startsWith('RIFF') && head.slice(8,12) === 'WEBP')))
      throw Error('格式不支持，请选择 PDF、PNG、JPEG 或 WebP');
    if (!blob.type.startsWith('image/')) blob = blob.slice(0,blob.size,'image/' +
      (head.startsWith('\x89') ? 'png' : head.startsWith('RIFF') ? 'webp' : 'jpeg'));
    progress('正在解码图片…');
    let image;
    try { image = await timed(createImageBitmap(blob), 10000, "图片解码超时"); }
    catch { throw Error('图片解码失败，请重新下载原图'); }
    return { type: '图片', count: 1, close: () => image.close(),
      async page() {
        const c = canvas(image.width, image.height);
        c.getContext('2d').drawImage(image, 0, 0);
        return c;
      }
    };
  }
  return { parse, platform, expired, read, open, warm, displayImage };
})();
