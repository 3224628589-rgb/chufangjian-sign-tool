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
  async function read(row) {
    if (row.local) return row.local;
    if (expired(row)) throw Error('链接已过期，请重新取图或选择本地文件');
    const url = parse(row.imageUrl);
    if (!url) throw Error('缺少有效链接，请选择本地文件');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const res = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer',
        cache: 'no-store', signal: controller.signal });
      if ([401,403].includes(res.status)) throw Error('访问被拒绝，链接可能已失效，请重新取图');
      if (!res.ok) throw Error('文件请求失败（HTTP ' + res.status + '）');
      if (Number(res.headers.get('Content-Length')) > limit) throw Error('文件超过 30 MB');
      return await res.blob();
    } catch (err) {
      if (err.name === 'AbortError') throw Error('下载超时，请重试');
      if (err instanceof TypeError) throw Error('跨域或网络限制，请打开原件后选择本地文件');
      throw err;
    } finally { clearTimeout(timer); }
  }
  function canvas(width, height) {
    if (!width || !height || width * height > 24000000 || Math.max(width, height) > 12000)
      throw Error('页面尺寸异常，请缩小后重新导入');
    const c = document.createElement('canvas');
    c.width = Math.ceil(width);
    c.height = Math.ceil(height);
    return c;
  }
  async function open(blob) {
    if (!blob.size || blob.size > limit) throw Error('文件为空或超过 30 MB');
    const bytes = new Uint8Array(await blob.slice(0, 1024).arrayBuffer());
    const head = String.fromCharCode(...bytes);
    if (head.includes('%PDF-')) {
      let pdfjs;
      try { pdfjs = await import(pdfRoot + 'pdf.min.mjs'); }
      catch { throw Error('无法加载 PDF 组件，请用最新版 Chrome 或 Edge 打开网页版'); }
      pdfjs.GlobalWorkerOptions.workerSrc = pdfRoot + 'pdf.worker.min.mjs';
      const task = pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()),
        cMapUrl: pdfRoot + 'cmaps/', cMapPacked: true, standardFontDataUrl: pdfRoot + 'standard_fonts/',
        wasmUrl: pdfRoot + 'wasm/', isEvalSupported: false, enableXfa: false, stopAtErrors: true });
      let doc;
      try {
        doc = await task.promise;
        if (doc.numPages > 30) throw Error('页数超过 30，请拆分 PDF');
      } catch (err) {
        await task.destroy();
        if (err.name === 'PasswordException') throw Error('PDF 有密码，请先解锁');
        if (err.message.includes('页数超过')) throw err;
        throw Error('无法读取 PDF，请检查文件是否完整');
      }
      return {
        type: 'PDF', count: doc.numPages, close: () => doc.destroy(),
        async page(n) {
          const page = await doc.getPage(n);
          try {
            const {width, height} = page.getViewport({ scale: 1 });
            const viewport = page.getViewport({ scale: Math.min(2.5, 3600 / Math.max(width, height)) });
            const c = canvas(viewport.width, viewport.height);
            await page.render({ canvasContext: c.getContext('2d'), viewport }).promise;
            return c;
          } catch { throw Error('PDF 第 ' + n + ' 页渲染失败，请检查原文件'); }
          finally { page.cleanup(); }
        }
      };
    }
    if (!(head.startsWith('\x89PNG') || head.startsWith('\xff\xd8\xff') ||
          (head.startsWith('RIFF') && head.slice(8,12) === 'WEBP')))
      throw Error('格式不支持，请选择 PDF、PNG、JPEG 或 WebP');
    if (!blob.type.startsWith('image/')) blob = blob.slice(0,blob.size,'image/' +
      (head.startsWith('\x89') ? 'png' : head.startsWith('RIFF') ? 'webp' : 'jpeg'));
    let image;
    try { image = await createImageBitmap(blob); }
    catch { throw Error('图片解码失败，请重新下载原图'); }
    return { type: '图片', count: 1, close: () => image.close(),
      async page() {
        const c = canvas(image.width, image.height);
        c.getContext('2d').drawImage(image, 0, 0);
        return c;
      }
    };
  }
  return { parse, platform, expired, read, open };
})();
