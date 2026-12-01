// ==UserScript==
// @name         AFF 文章导出器（TXT/DOCX/EPUB）
// @namespace    aff.export.story
// @version      1.4
// @author       Vanessa Kang/zaliangzhou
// @license      MIT
// @description  在 asianfanfics.com 的故事页右下角添加导出面板：自动抓取全部章节正文，打包下载为 TXT / DOCX / EPUB；v1.2 跟进 htmx 动态正文，v1.3 新增 EPUB 导出，v1.4 修序章——目录页序章走 /htmx/story/{id}/{令牌} 路由（章节是 /htmx/chapter/），并放过同前缀的 author/feed/comments 挂件
// @match        *://www.asianfanfics.com/*
// @match        *://asianfanfics.com/*
// @match        *://m.asianfanfics.com/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const DOCX_CDNS = [
    'https://cdn.jsdelivr.net/npm/docx@8.5.0/build/index.umd.js',
    'https://unpkg.com/docx@8.5.0/build/index.umd.js'
  ];
  const BLOCK_TAGS = ['P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'TR', 'PRE', 'UL', 'OL', 'TABLE'];
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // ================= 文本提取（不依赖渲染，DOMParser 解析稿也能用） =================
  function nodeText(node) {
    let out = '';
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) out += child.nodeValue;
      else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = child.tagName;
        if (tag === 'BR') { out += '\n'; continue; }
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') continue;
        const inner = nodeText(child);
        out += (BLOCK_TAGS.includes(tag) ? '\n' + inner + '\n' : inner);
      }
    }
    return out;
  }

  function normalize(text) {
    return text.split('\n').map(s => s.trim()).filter(Boolean).join('\n');
  }

  // 只认正文容器：#user-submitted-body / #bodyText 取字多者
  // via 为 null 表示两个容器都不存在（此时才有资格判墙）
  function getBodyInfo(doc) {
    let best = { text: '', via: null };
    for (const sel of ['#user-submitted-body', '#bodyText']) {
      const el = doc.querySelector(sel);
      if (!el) continue;
      const t = normalize(nodeText(el));
      if (t.length >= best.text.length) best = { text: t, via: sel };
    }
    return best;
  }

  // 判墙：容器不存在才判，原因按页面标记细分
  // 注意：目录页/章节页上的 "Subscribers only" 是常驻徽标，绝不能单独作为判墙依据
  function wallReason(doc) {
    const t = doc.body ? doc.body.textContent : '';
    if (/Are you over 18\?/i.test(t)) return '年龄验证墙（先在浏览器里点一次 I am over 18）';
    if (/This story is only available to subscribers|only available to subscribers/i.test(t)) return '订阅墙（账号无权限）';
    if (/href="\/login"/i.test((doc.body || {}).innerHTML || '') && /log in/i.test(t)) return '疑似游客页（登录态没带上，检查域名是否一致）';
    return '未找到正文容器（页面结构变化？请反馈）';
  }

  // v1.2 核心改动：正文是 htmx 动态换入的——章节页静态 HTML 里只有占位框和
  // <div hx-get="/htmx/chapter/{内容ID}/{令牌}" hx-trigger="load">，真正的正文
  // 要再请求这个接口。而 "This content couldn't be loaded" 提示框
  // (#content-load-error) 恰好也在正文容器里，必须剔除，否则就会抓到一排报错文案。
  function findContentHxGet(doc) {
    // 正文路由有两种：章节页 /htmx/chapter/{内容ID}/{令牌}，目录页序章 /htmx/story/{ID}/{令牌}
    // 同页还有 /htmx/story/author|feed|comments/... 挂件（第二段不是数字ID），必须排除
    const re = /^\/htmx\/(chapter|story)\/\d+\/[A-Za-z0-9_-]+\/?$/;
    const el = [...doc.querySelectorAll('[hx-get]')].find(e => re.test(e.getAttribute('hx-get') || ''));
    return el ? el.getAttribute('hx-get') : null;
  }

  async function fetchFragment(hxUrl) {
    const res = await fetch(new URL(hxUrl, location.origin).href, {
      credentials: 'include',
      headers: { 'HX-Request': 'true' }
    });
    if (!res.ok) return { ok: false, status: res.status };
    const html = await res.text();
    const fdoc = new DOMParser().parseFromString(html, 'text/html');
    // 内容片段自带 #user-submitted-body（与页面正文容器同名），取不到就用整个片段
    const root = fdoc.querySelector('#user-submitted-body') || fdoc.body;
    return { ok: true, text: normalize(nodeText(root)) };
  }

  // 统一取正文：优先 htmx 接口，接口失败再退回容器静态文本（老式内联正文的兜底）
  // 返回 { text, via, hxFail }：via='htmx接口'|容器选择器|null；hxFail=接口失败原因
  async function fetchBody(doc) {
    doc.querySelectorAll('#content-load-error').forEach(e => e.remove());
    const hxUrl = findContentHxGet(doc);
    if (hxUrl) {
      try {
        const frag = await fetchFragment(hxUrl);
        if (frag.ok && frag.text) return { text: frag.text, via: 'htmx接口', hxFail: null };
        const info = getBodyInfo(doc);
        if (info.text) return { text: info.text, via: info.via, hxFail: null };
        return { text: '', via: null, hxFail: frag.ok ? '接口返回空内容' : ('HTTP ' + frag.status) };
      } catch (e) {
        return { text: '', via: null, hxFail: '请求异常：' + e.message };
      }
    }
    const info = getBodyInfo(doc);
    return { text: info.text, via: info.via, hxFail: null };
  }

  async function fetchDoc(url) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return new DOMParser().parseFromString(await res.text(), 'text/html');
  }

  function getStoryId(pathname) {
    const m = pathname.match(/^\/story\/view\/(\d+)/);
    return m ? m[1] : null;
  }

  function safeName(s) {
    return s.replace(/[\\/:*?"<>|\r\n]+/g, '_').trim().slice(0, 80) || 'aff_story';
  }

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // ================= DOCX 引擎按需加载（CDN 失败则降级 .doc） =================
  function loadDocxLib() {
    return new Promise((resolve, reject) => {
      let i = 0;
      const tryNext = () => {
        if (i >= DOCX_CDNS.length) return reject(new Error('CDN 全部不可达'));
        const s = document.createElement('script');
        const timer = setTimeout(() => { s.remove(); tryNext(); }, 10000);
        s.onload = () => {
          clearTimeout(timer);
          window.docx ? resolve(window.docx) : (s.remove(), tryNext());
        };
        s.onerror = () => { clearTimeout(timer); s.remove(); tryNext(); };
        s.src = DOCX_CDNS[i++];
        document.head.appendChild(s);
      };
      tryNext();
    });
  }

  function linesToDocxParas(text, docxLib) {
    const { Paragraph } = docxLib;
    return text.split('\n').map(line => new Paragraph({ text: line, spacing: { after: 160 } }));
  }

  // ================= 抓取主流程 =================
  function collectChaptersFrom(doc, storyId) {
    const map = new Map();
    doc.querySelectorAll('a[href*="/story/view/' + storyId + '/"]').forEach(a => {
      const m = (a.getAttribute('href') || '').match(new RegExp('/story/view/' + storyId + '/(\\d+)'));
      if (m) map.set(Number(m[1]), a.getAttribute('href'));
    });
    return [...map.entries()]
      .sort((x, y) => x[0] - y[0])
      .map(([n, href]) => ({ n, href: new URL(href, location.origin).href }));
  }

  async function collectStory(status) {
    const storyId = getStoryId(location.pathname);
    if (!storyId) throw new Error('当前页面不是故事页');

    // ① 标题/作者：优先用当前打开的页面（所见即所得）
    //    章节页 h1 是章节名，故事标题要用 #storyViewMeta 的 data-history-title
    const liveMeta = document.querySelector('#storyViewMeta');
    let title = (liveMeta && liveMeta.dataset.historyTitle)
      || ((document.querySelector('main h1') || {}).textContent || '').trim()
      || '';
    let author = ((document.querySelector('main a[href^="/profile/"]') || {}).textContent || '').trim();

    // ② 章节列表：优先当前页面 DOM（TOC 对话框就在里面），不行再抓目录页
    status('从当前页面读取章节目录…');
    let chapters = collectChaptersFrom(document, storyId);
    const indexUrl = location.origin + '/story/view/' + storyId;
    if (!chapters.length) {
      status('当前页没有目录，抓取目录页 ' + indexUrl);
      const idxDoc = await fetchDoc(indexUrl);
      chapters = collectChaptersFrom(idxDoc, storyId);
    }

    // ③ 序章：尽力而为，绝不因此中断（有的作者不写序章，有的序章受保护）
    let foreword = { title: '序章 Foreword', text: '', wall: null };
    status('尝试抓取序章…');
    try {
      const idxDoc = await fetchDoc(indexUrl);
      const info = await fetchBody(idxDoc);
      if (info.via) {
        foreword.text = info.text;
        if (!foreword.text) foreword.wall = '序章容器存在但无文字（可能没写序章）';
      } else {
        foreword.wall = info.hxFail
          ? '序章正文接口加载失败（' + info.hxFail + '），不影响章节'
          : '序章未获取（' + wallReason(idxDoc) + '），不影响章节';
      }
      if (!title) title = ((idxDoc.querySelector('main h1') || {}).textContent || '').trim();
      if (!author) author = ((idxDoc.querySelector('main a[href^="/profile/"]') || {}).textContent || '').trim();
    } catch (e) {
      foreword.wall = '序章抓取失败：' + e.message + '，不影响章节';
    }

    if (!title) title = '故事' + storyId;
    if (!author) author = '未知';
    if (!chapters.length) status('警告：未找到任何章节链接，将只导出序章');

    // ④ 逐章抓取：容器在 = 成功（不限字数，短章节不误伤）
    const results = [];
    let guestHits = 0;
    for (let i = 0; i < chapters.length; i++) {
      status('抓取第 ' + (i + 1) + '/' + chapters.length + ' 章…');
      const ch = chapters[i];
      try {
        const doc = await fetchDoc(ch.href);
        const chMeta = doc.querySelector('#storyViewMeta');
        const chTitle = ((chMeta && chMeta.dataset.chapterTitle)
          || ((doc.querySelector('main h1') || {}).textContent || '')
          || ('Chapter ' + ch.n)).trim();
        const info = await fetchBody(doc);
        let wall = null;
        if (info.via) {
          if (!info.text) wall = '本章容器内无文字（可能纯图片章）';
        } else {
          wall = info.hxFail
            ? ('正文接口加载失败（' + info.hxFail + '）')
            : wallReason(doc);
          if (/游客页/.test(wall)) guestHits++;
        }
        results.push({ n: ch.n, href: ch.href, title: chTitle, text: info.text, wall });
      } catch (e) {
        results.push({ n: ch.n, href: ch.href, title: 'Chapter ' + ch.n, text: '', wall: '抓取失败：' + e.message });
      }
      await sleep(250);
    }

    const okCount = results.filter(r => !r.wall || /无文字/.test(r.wall)).length;
    const summary = '章节结果：成功 ' + okCount + '/' + results.length
      + (guestHits ? '（其中 ' + guestHits + ' 章抓到游客页——登录态没带上，检查地址栏域名与登录时一致）' : '');
    status(summary);
    return { storyId, title, author, indexUrl, foreword, chapters: results };
  }

  // ================= 生成 TXT / DOCX =================
  function buildTxt(data, includeForeword) {
    const L = [];
    L.push('《' + data.title + '》', '作者：' + data.author, '来源：' + data.indexUrl,
      '导出：' + new Date().toLocaleString('zh-CN'), '='.repeat(40), '');
    if (includeForeword && data.foreword.text) {
      L.push('【' + data.foreword.title + '】', '', data.foreword.text, '');
    } else if (includeForeword && data.foreword.wall) {
      L.push('【序章】（' + data.foreword.wall + '）', '');
    }
    for (const ch of data.chapters) {
      L.push('-'.repeat(40), '【' + ch.title + '】' + (ch.wall ? '（' + ch.wall + '）' : ''), '');
      if (ch.text && (!ch.wall || /无文字/.test(ch.wall))) L.push(ch.text, '');
    }
    if (!data.chapters.length && !(includeForeword && data.foreword.text)) L.push('（没有可导出的内容）');
    return L.join('\n');
  }

  function buildDocFallback(data, includeForeword) {
    const parts = [];
    parts.push('<h1>《' + esc(data.title) + '》</h1>',
      '<p><b>作者：' + esc(data.author) + '</b></p>',
      '<p>来源：' + esc(data.indexUrl) + '</p><hr>');
    const block = (t, wall) => {
      if (t && (!wall || /无文字/.test(wall))) t.split('\n').forEach(line => parts.push('<p>' + esc(line) + '</p>'));
      else if (wall) parts.push('<p><i>[' + esc(wall) + ']</i></p>');
    };
    if (includeForeword) {
      parts.push('<h2>' + esc(data.foreword.title) + '</h2>');
      block(data.foreword.text, data.foreword.wall);
    }
    for (const ch of data.chapters) {
      parts.push('<h2>' + esc(ch.title) + '</h2>');
      block(ch.text, ch.wall);
    }
    const html = '<html xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8">'
      + '<title>' + esc(data.title) + '</title></head><body>' + parts.join('') + '</body></html>';
    return new Blob([html], { type: 'application/ms-word;charset=utf-8' });
  }

  async function buildDocx(data, includeForeword, status) {
    status('加载 DOCX 引擎…');
    let lib = null;
    try { lib = await loadDocxLib(); } catch (e) { /* 降级 */ }
    if (!lib) {
      status('DOCX 引擎不可达（CDN被墙），已降级为 Word 兼容 .doc');
      return { blob: buildDocFallback(data, includeForeword), name: safeName(data.title) + '.doc' };
    }
    const { Document, Packer, Paragraph, TextRun, HeadingLevel, AlignmentType } = lib;
    const children = [
      new Paragraph({ text: '《' + data.title + '》', heading: HeadingLevel.TITLE, alignment: AlignmentType.CENTER }),
      new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: '作者：' + data.author, bold: true })] }),
      new Paragraph({ alignment: AlignmentType.CENTER, text: '来源：' + data.indexUrl }),
      new Paragraph({ text: '' })
    ];
    if (includeForeword) {
      children.push(new Paragraph({ text: data.foreword.title, heading: HeadingLevel.HEADING_1 }));
      if (data.foreword.text) children.push(...linesToDocxParas(data.foreword.text, lib));
      else if (data.foreword.wall) children.push(new Paragraph({ text: '（' + data.foreword.wall + '）', italics: true }));
    }
    for (const ch of data.chapters) {
      children.push(new Paragraph({ text: ch.title + (ch.wall ? '（' + ch.wall + '）' : ''), heading: HeadingLevel.HEADING_1 }));
      if (ch.text && (!ch.wall || /无文字/.test(ch.wall))) children.push(...linesToDocxParas(ch.text, lib));
    }
    const doc = new Document({ sections: [{ children }] });
    status('生成 DOCX 文件…');
    const blob = await Packer.toBlob(doc);
    return { blob, name: safeName(data.title) + '.docx' };
  }

  // ================= EPUB 生成（v1.3 新增：零依赖自实现 ZIP，EPUB 2.0 + NCX） =================
  const str2u8 = (s) => new TextEncoder().encode(s);

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c;
    }
    return t;
  })();

  function crc32(u8) {
    let c = -1;
    for (let i = 0; i < u8.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ u8[i]) & 0xFF];
    return (c ^ -1) >>> 0;
  }

  // STORED（不压缩）打包：EPUB 规范要求 mimetype 必须是首个条目且不压缩，
  // 其余文件全部不压缩也完全合规，只是体积略大——换来的是不依赖任何 CDN
  function makeZip(fileList, mime) {
    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const chunks = [], central = [];
    let offset = 0;
    for (const f of fileList) {
      const nameU8 = str2u8(f.name);
      const crc = crc32(f.u8);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true);
      lh.setUint16(8, 0, true);
      lh.setUint16(10, dosTime, true);
      lh.setUint16(12, dosDate, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, f.u8.length, true);
      lh.setUint32(22, f.u8.length, true);
      lh.setUint16(26, nameU8.length, true);
      lh.setUint16(28, 0, true);
      chunks.push(new Uint8Array(lh.buffer), nameU8, f.u8);
      central.push({ nameU8, crc, size: f.u8.length, offset });
      offset += 30 + nameU8.length + f.u8.length;
    }
    const cdStart = offset;
    for (const c of central) {
      const cd = new DataView(new ArrayBuffer(46));
      cd.setUint32(0, 0x02014b50, true);
      cd.setUint16(4, 20, true);
      cd.setUint16(6, 20, true);
      cd.setUint16(8, 0x0800, true);
      cd.setUint16(10, 0, true);
      cd.setUint16(12, dosTime, true);
      cd.setUint16(14, dosDate, true);
      cd.setUint32(16, c.crc, true);
      cd.setUint32(20, c.size, true);
      cd.setUint32(24, c.size, true);
      cd.setUint16(28, c.nameU8.length, true);
      cd.setUint32(42, c.offset, true);
      chunks.push(new Uint8Array(cd.buffer), c.nameU8);
      offset += 46 + c.nameU8.length;
    }
    const eocd = new DataView(new ArrayBuffer(22));
    eocd.setUint32(0, 0x06054b50, true);
    eocd.setUint16(8, central.length, true);
    eocd.setUint16(10, central.length, true);
    eocd.setUint32(12, offset - cdStart, true);
    eocd.setUint32(16, cdStart, true);
    chunks.push(new Uint8Array(eocd.buffer));
    return new Blob(chunks, { type: mime || 'application/epub+zip' });
  }

  const xmlEscape = (s) => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const XH = (title, body) => '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">\n'
    + '<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh"><head><title>' + xmlEscape(title)
    + '</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body>' + body + '</body></html>';

  function pagePs(text, note) {
    let ps = (text || '').split('\n').map(l => '<p>' + xmlEscape(l) + '</p>').join('\n');
    if (note) ps += (ps ? '\n' : '') + '<p class="note">（' + xmlEscape(note) + '）</p>';
    return ps || '<p class="note">（本章无文字内容）</p>';
  }

  function buildEpub(data, includeForeword) {
    let uuid;
    try { uuid = crypto.randomUUID(); } catch (e) {
      uuid = 'uuid-' + Date.now() + '-' + Math.random().toString(16).slice(2);
    }
    const files = [];
    files.push({ name: 'mimetype', u8: str2u8('application/epub+zip') });
    files.push({ name: 'META-INF/container.xml', u8: str2u8('<?xml version="1.0" encoding="UTF-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>') });
    files.push({ name: 'OEBPS/style.css', u8: str2u8('body{font-family:serif;line-height:1.7;margin:1em}h2{font-size:1.2em;margin:1.2em 0 .8em;border-bottom:1px solid #999;padding-bottom:.3em}p{margin:.4em 0}p.note{opacity:.7;font-size:.9em}.titlepage{margin-top:30%}.titlepage h1{text-align:center}.titlepage p{text-align:center}') });
    files.push({ name: 'OEBPS/title.xhtml', u8: str2u8(XH(data.title, '<div class="titlepage"><h1>《' + xmlEscape(data.title) + '》</h1><p>' + xmlEscape(data.author) + '</p><p>来源：' + xmlEscape(data.indexUrl) + '</p><p>导出：' + xmlEscape(new Date().toLocaleString('zh-CN')) + '</p></div>')) });

    const items = [
      { id: 'ncx', href: 'toc.ncx', type: 'application/x-dtbncx+xml' },
      { id: 'css', href: 'style.css', type: 'text/css' },
      { id: 'title', href: 'title.xhtml', type: 'application/xhtml+xml' }
    ];
    const spine = ['title'];
    const nav = [];
    if (includeForeword && (data.foreword.text || data.foreword.wall)) {
      files.push({ name: 'OEBPS/foreword.xhtml', u8: str2u8(XH(data.foreword.title, '<h2>' + xmlEscape(data.foreword.title) + '</h2>' + pagePs(data.foreword.text, data.foreword.text ? null : data.foreword.wall))) });
      items.push({ id: 'fw', href: 'foreword.xhtml', type: 'application/xhtml+xml' });
      spine.push('fw');
      nav.push({ id: 'npF', label: data.foreword.title, src: 'foreword.xhtml' });
    }
    data.chapters.forEach((ch, i) => {
      const fname = 'ch' + (i + 1) + '.xhtml';
      const usable = ch.text && (!ch.wall || /无文字/.test(ch.wall));
      files.push({ name: 'OEBPS/' + fname, u8: str2u8(XH(ch.title, '<h2>' + xmlEscape(ch.title) + '</h2>' + pagePs(usable ? ch.text : '', !usable && ch.wall ? ch.wall : null))) });
      items.push({ id: 'ch' + (i + 1), href: fname, type: 'application/xhtml+xml' });
      spine.push('ch' + (i + 1));
      nav.push({ id: 'np' + (i + 1), label: ch.title + (ch.wall ? '（' + ch.wall + '）' : ''), src: fname });
    });

    files.push({ name: 'OEBPS/content.opf', u8: str2u8('<?xml version="1.0" encoding="UTF-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bookid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf"><dc:title>' + xmlEscape(data.title) + '</dc:title><dc:creator opf:role="aut">' + xmlEscape(data.author) + '</dc:creator><dc:language>zh</dc:language><dc:identifier id="bookid">urn:uuid:' + uuid + '</dc:identifier><dc:source>' + xmlEscape(data.indexUrl) + '</dc:source></metadata><manifest>' + items.map(i => '<item id="' + i.id + '" href="' + i.href + '" media-type="' + i.type + '"/>').join('') + '</manifest><spine toc="ncx">' + spine.map(id => '<itemref idref="' + id + '"/>').join('') + '</spine></package>') });
    files.push({ name: 'OEBPS/toc.ncx', u8: str2u8('<?xml version="1.0" encoding="UTF-8"?>\n<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="urn:uuid:' + uuid + '"/><meta name="dtb:depth" content="1"/><meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head><docTitle><text>' + xmlEscape(data.title) + '</text></docTitle><navMap>' + nav.map((p, i) => '<navPoint id="' + p.id + '" playOrder="' + (i + 1) + '"><navLabel><text>' + xmlEscape(p.label) + '</text></navLabel><content src="' + p.src + '"/></navPoint>').join('') + '</navMap></ncx>') });
    return makeZip(files);
  }

  // ================= 导出面板 UI =================
  let panel = null, statusEl = null, busy = false;

  function setStatus(msg) { if (statusEl) statusEl.textContent = msg; }

  async function doExport(kind, includeForeword) {
    if (busy) return;
    busy = true;
    setButtonsDisabled(true);
    const t0 = Date.now();
    try {
      const data = await collectStory(setStatus);
      if (kind === 'txt') {
        const txt = buildTxt(data, includeForeword);
        download(new Blob(['\uFEFF' + txt], { type: 'text/plain;charset=utf-8' }), safeName(data.title) + '.txt');
        setStatus('完成：TXT 已下载（' + data.chapters.length + '章，用时' + Math.round((Date.now() - t0) / 1000) + '秒）');
      } else if (kind === 'epub') {
        setStatus('生成 EPUB 文件…');
        const blob = buildEpub(data, includeForeword);
        download(blob, safeName(data.title) + '.epub');
        setStatus('完成：EPUB 已下载（' + data.chapters.length + '章，用时' + Math.round((Date.now() - t0) / 1000) + '秒）');
      } else {
        const { blob, name } = await buildDocx(data, includeForeword, setStatus);
        download(blob, name);
        setStatus('完成：' + name + ' 已下载（' + data.chapters.length + '章，用时' + Math.round((Date.now() - t0) / 1000) + '秒）');
      }
    } catch (e) {
      setStatus('失败：' + e.message);
    }
    busy = false;
    setButtonsDisabled(false);
  }

  function setButtonsDisabled(d) {
    panel.querySelectorAll('button[data-kind]').forEach(b => { b.disabled = d; b.style.opacity = d ? '.5' : '1'; });
  }

  function buildPanel() {
    const dark = document.documentElement.classList.contains('dark');
    panel = document.createElement('div');
    panel.id = 'aff-export-panel';
    panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483000;width:230px;'
      + 'font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;'
      + 'background:' + (dark ? '#0f172a' : '#fff') + ';color:' + (dark ? '#e2e8f0' : '#1e293b') + ';'
      + 'border:1px solid ' + (dark ? '#334155' : '#e2e8f0') + ';border-radius:10px;'
      + 'box-shadow:0 6px 20px rgba(0,0,0,.18);overflow:hidden';

    const head = document.createElement('div');
    head.textContent = '⬇ AFF 文章导出';
    head.style.cssText = 'padding:8px 12px;font-weight:700;background:rgba(99,102,241,.12);cursor:pointer;user-select:none';
    head.title = '点击收起/展开';
    panel.appendChild(head);

    const body = document.createElement('div');
    body.style.cssText = 'padding:10px 12px 12px';
    panel.appendChild(body);

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:8px';
    body.appendChild(btnRow);

    [['txt', '导出 TXT'], ['docx', '导出 DOCX'], ['epub', '导出 EPUB']].forEach(([kind, label]) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.dataset.kind = kind;
      b.style.cssText = 'flex:1;min-height:30px;border:0;border-radius:6px;cursor:pointer;'
        + 'background:#6366f1;color:#fff;font-weight:600;font-size:11px;padding:0 4px';
      b.onclick = () => doExport(kind, chk.checked);
      btnRow.appendChild(b);
    });

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = true;
    chk.id = 'aff-export-fw';

    const lbl = document.createElement('label');
    lbl.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:8px;font-size:12px;cursor:pointer';
    lbl.appendChild(chk);
    lbl.appendChild(document.createTextNode('包含序章（Foreword）'));
    body.appendChild(lbl);

    statusEl = document.createElement('div');
    statusEl.style.cssText = 'margin-top:8px;font-size:11px;opacity:.75;word-break:break-all;max-height:66px;overflow:auto';
    statusEl.textContent = '就绪';
    body.appendChild(statusEl);

    head.onclick = () => {
      const hidden = body.style.display === 'none';
      body.style.display = hidden ? 'block' : 'none';
    };
    document.body.appendChild(panel);
  }

  // htmx 换页/整页跳转后面板可能消失，定时保证存在（仅故事页）
  setInterval(() => {
    if (!/^\/story\/view\//.test(location.pathname)) return;
    if (!document.body) return;
    if (!document.getElementById('aff-export-panel')) buildPanel();
  }, 1200);
})();
