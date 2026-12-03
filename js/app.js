/* 点词读绘本 - 主逻辑
 * PDF.js 渲染扫描版 PDF → Tesseract.js OCR 拿单词坐标 → 覆盖热区 → 点击发音 + 查词
 */

pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

// ---------- 状态 ----------
let mode = null;      // 'pdf' | 'epub'
let pdfDoc = null;
let pageNum = 1;
let ocrCache = {};   // { 页码: [{text, x0,y0,x1,y1}] }  坐标为 canvas 像素
let currentWord = null;
let epubBook = null;
let epubRendition = null;

// ---------- 元素 ----------
const $ = id => document.getElementById(id);
const canvas = $('pdfCanvas');
const wordLayer = $('wordLayer');
const pageContainer = $('pageContainer');

// ---------- 状态提示（复用 OCR 进度条区域） ----------
function showStatus(msg, isError) {
  const bar = $('ocrStatus');
  bar.style.display = 'block';
  bar.style.background = isError ? '#fff1f0' : '#fffbe6';
  bar.style.color = isError ? '#cf1322' : '#8a6d3b';
  $('ocrText').textContent = msg;
  if (isError) {
    setTimeout(() => { bar.style.display = 'none'; }, 6000);
  }
}
function hideStatus() {
  $('ocrStatus').style.display = 'none';
}

// ---------- 打开文件（按格式分流） ----------
$('fileInput').addEventListener('change', async e => {
  const file = e.target.files[0];
  if (!file) return;
  const isEpub = /\.epub$/i.test(file.name);
  $('emptyTip').style.display = 'none';
  $('wordPopup').style.display = 'none';
  showStatus(`正在打开 ${file.name} ...`);

  try {
    if (isEpub) {
      if (typeof ePub === 'undefined') {
        throw new Error('EPUB 引擎未加载成功，请刷新页面重试');
      }
      mode = 'epub';
      pageContainer.style.display = 'none';
      $('epubContainer').style.display = 'block';
      $('ocrBtn').style.display = 'none';
      await loadEpub(file);
    } else {
      mode = 'pdf';
      if (epubBook) { epubBook.destroy(); epubBook = null; }
      $('epubContainer').style.display = 'none';
      pageContainer.style.display = 'block';
      $('ocrBtn').style.display = '';
      const buf = await file.arrayBuffer();
      pdfDoc = await pdfjsLib.getDocument({ data: buf }).promise;
      pageNum = 1;
      ocrCache = {};
      $('ocrBtn').disabled = false;
      await renderPage();
    }
    $('pageNav').style.display = 'flex';
    hideStatus();
  } catch (err) {
    console.error(err);
    showStatus('打开失败：' + err.message, true);
    $('emptyTip').style.display = 'block';
    $('epubContainer').style.display = 'none';
  }
  e.target.value = ''; // 允许重复选同一文件
});

// ---------- 渲染页面 ----------
async function renderPage() {
  const page = await pdfDoc.getPage(pageNum);
  const containerWidth = $('reader').clientWidth - 24;
  const baseViewport = page.getViewport({ scale: 1 });
  // 按屏幕宽度适配，用 2 倍分辨率保证 OCR 和显示清晰
  const scale = (containerWidth / baseViewport.width) * 2;
  const viewport = page.getViewport({ scale });

  canvas.width = viewport.width;
  canvas.height = viewport.height;
  pageContainer.style.width = containerWidth + 'px';

  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;

  $('pageInfo').textContent = `${pageNum} / ${pdfDoc.numPages}`;
  wordLayer.innerHTML = '';

  // 已识别过的页直接恢复热区
  if (ocrCache[pageNum]) {
    drawWordBoxes(ocrCache[pageNum]);
    $('ocrBtn').textContent = '✅ 已识别';
  } else {
    $('ocrBtn').textContent = '🔍 识别本页';
  }
}

$('prevBtn').addEventListener('click', () => {
  if (mode === 'epub') { epubRendition && epubRendition.prev(); return; }
  if (pageNum > 1) { pageNum--; renderPage(); }
});
$('nextBtn').addEventListener('click', () => {
  if (mode === 'epub') { epubRendition && epubRendition.next(); return; }
  if (pageNum < pdfDoc.numPages) { pageNum++; renderPage(); }
});

// ---------- EPUB 加载与点词 ----------
async function loadEpub(file) {
  if (epubBook) epubBook.destroy();
  epubBook = ePub(await file.arrayBuffer());
  epubRendition = epubBook.renderTo('epubContainer', {
    width: '100%',
    height: '100%',
    flow: 'scrolled-doc',   // 上下滚动，适合手机
    spread: 'none'
  });
  epubRendition.themes.fontSize('110%');

  // 每渲染完一个章节，把单词包成可点击的 span（真文字，无需 OCR）
  epubRendition.on('rendered', () => {
    epubRendition.getContents().forEach(contents => wrapWords(contents.document));
  });
  epubRendition.on('relocated', location => {
    $('pageInfo').textContent = `章节 ${location.start.index + 1} / ${epubBook.spine.length}`;
  });

  await epubRendition.display();
}

// 把文档里的英文单词包成 <span class="epub-word">
function wrapWords(doc) {
  // 注入单词热区样式（epub 渲染在 iframe 里，外部 CSS 进不去）
  if (!doc.getElementById('word-tap-style')) {
    const style = doc.createElement('style');
    style.id = 'word-tap-style';
    style.textContent = `
      .epub-word { cursor: pointer; border-radius: 3px; }
      .epub-word:active { background: rgba(74,108,247,.35); outline: 2px solid #4a6cf7; }`;
    doc.head.appendChild(style);
  }

  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
    acceptNode: node =>
      /[a-zA-Z]/.test(node.textContent) &&
      !/^(script|style)$/i.test(node.parentElement.tagName)
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_REJECT
  });

  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);

  textNodes.forEach(node => {
    const frag = doc.createDocumentFragment();
    // 按单词切分，保留空格和标点
    node.textContent.split(/([a-zA-Z]+(?:['’-][a-zA-Z]+)*)/).forEach(part => {
      if (/^[a-zA-Z]/.test(part)) {
        const span = doc.createElement('span');
        span.className = 'epub-word';
        span.textContent = part;
        span.addEventListener('click', () => onEpubWordTap(part, span));
        frag.appendChild(span);
      } else if (part) {
        frag.appendChild(doc.createTextNode(part));
      }
    });
    node.parentNode.replaceChild(frag, node);
  });
}

function onEpubWordTap(word, span) {
  doc_highlight(word, span);
  currentWord = word;
  speak(word);
  showPopup(word, '', '查询中...');
  lookupWord(word).then(info => {
    if (currentWord !== word) return;
    showPopup(word, info.phonetic, info.meaning);
  });
}

function doc_highlight(word, span) {
  span.ownerDocument.querySelectorAll('.epub-word.active')
    .forEach(s => s.style.cssText = '');
  span.style.cssText = 'background:rgba(74,108,247,.35);outline:2px solid #4a6cf7;';
}

// ---------- OCR 识别 ----------
$('ocrBtn').addEventListener('click', async () => {
  if (!pdfDoc || ocrCache[pageNum]) return;
  $('ocrBtn').disabled = true;
  $('ocrStatus').style.display = 'block';

  try {
    const result = await Tesseract.recognize(canvas, 'eng', {
      logger: m => {
        if (m.status === 'recognizing text') {
          const pct = Math.round(m.progress * 100);
          $('ocrProgress').style.width = pct + '%';
          $('ocrText').textContent = `识别中... ${pct}%（首次需下载识别引擎，稍慢）`;
        }
      }
    });

    // 提取单词级结果（含坐标，过滤置信度过低的）
    const words = (result.data.words || [])
      .filter(w => w.confidence > 40 && /[a-zA-Z]/.test(w.text))
      .map(w => ({
        text: w.text,
        x0: w.bbox.x0, y0: w.bbox.y0,
        x1: w.bbox.x1, y1: w.bbox.y1
      }));

    ocrCache[pageNum] = words;
    drawWordBoxes(words);
    $('ocrText').textContent = `识别完成，共 ${words.length} 个单词，点击单词试试！`;
    $('ocrBtn').textContent = '✅ 已识别';
  } catch (err) {
    $('ocrText').textContent = '识别失败：' + err.message;
  } finally {
    $('ocrBtn').disabled = false;
    setTimeout(() => { $('ocrStatus').style.display = 'none'; $('ocrProgress').style.width = 0; }, 2500);
  }
});

// ---------- 单词热区 ----------
function drawWordBoxes(words) {
  wordLayer.innerHTML = '';
  const frag = document.createDocumentFragment();
  words.forEach(w => {
    const box = document.createElement('div');
    box.className = 'word-box';
    // 用百分比定位，canvas 缩放时热区自动跟随
    box.style.left   = (w.x0 / canvas.width  * 100) + '%';
    box.style.top    = (w.y0 / canvas.height * 100) + '%';
    box.style.width  = ((w.x1 - w.x0) / canvas.width  * 100) + '%';
    box.style.height = ((w.y1 - w.y0) / canvas.height * 100) + '%';
    box.addEventListener('click', () => onWordTap(w, box));
    frag.appendChild(box);
  });
  wordLayer.appendChild(frag);
}

// ---------- 点词：发音 + 查词 ----------
async function onWordTap(w, box) {
  document.querySelectorAll('.word-box.active').forEach(b => b.classList.remove('active'));
  box.classList.add('active');

  const word = w.text.replace(/[^a-zA-Z''-]/g, '');
  if (!word) return;
  currentWord = word;

  speak(word); // 先发声，不等网络
  showPopup(word, '', '查询中...');

  const info = await lookupWord(word);
  if (currentWord !== word) return; // 已点了别的词
  showPopup(word, info.phonetic, info.meaning);
}

function showPopup(word, phonetic, meaning) {
  $('popupWord').textContent = word;
  $('popupPhonetic').textContent = phonetic;
  $('popupMeaning').innerHTML = meaning;
  $('wordPopup').style.display = 'block';
}

$('closePopup').addEventListener('click', () => {
  $('wordPopup').style.display = 'none';
  document.querySelectorAll('.word-box.active').forEach(b => b.classList.remove('active'));
});
$('speakBtn').addEventListener('click', () => currentWord && speak(currentWord));

// ---------- 词典查询（免费 API，英英释义 + 音标） ----------
async function lookupWord(word) {
  try {
    const res = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word.toLowerCase())}`);
    if (!res.ok) throw new Error('not found');
    const data = await res.json();
    const entry = data[0];
    const phonetic = entry.phonetic ||
      (entry.phonetics.find(p => p.text) || {}).text || '';
    const meaning = entry.meanings.slice(0, 3).map(m => {
      const defs = m.definitions.slice(0, 2).map(d => d.definition).join('；');
      return `<div><span class="pos">${m.partOfSpeech}</span>${defs}</div>`;
    }).join('');
    return { phonetic, meaning };
  } catch {
    return { phonetic: '', meaning: '<div style="color:#999">未查到释义（可能是人名/拟声词或网络问题）</div>' };
  }
}

// ---------- TTS 发音 ----------
function speak(text) {
  speechSynthesis.cancel();
  const utter = new SpeechSynthesisUtterance(text);
  utter.lang = 'en-US';
  utter.rate = 0.85; // 稍慢，适合学习
  const voice = speechSynthesis.getVoices().find(v => v.lang.startsWith('en'));
  if (voice) utter.voice = voice;
  speechSynthesis.speak(utter);
}
// 部分浏览器需先触发一次加载语音列表
speechSynthesis.getVoices();

// ---------- 生词本 ----------
function getWordbook() {
  return JSON.parse(localStorage.getItem('wordbook') || '[]');
}
function saveWordbook(list) {
  localStorage.setItem('wordbook', JSON.stringify(list));
  updateWbCount();
}
function updateWbCount() {
  $('wbCount').textContent = getWordbook().length;
}

$('addWordBtn').addEventListener('click', () => {
  if (!currentWord) return;
  const list = getWordbook();
  if (list.some(item => item.word === currentWord.toLowerCase())) {
    $('addWordBtn').textContent = '已在生词本中 ✓';
  } else {
    list.unshift({
      word: currentWord.toLowerCase(),
      phonetic: $('popupPhonetic').textContent,
      meaning: $('popupMeaning').textContent.slice(0, 100),
      time: Date.now()
    });
    saveWordbook(list);
    $('addWordBtn').textContent = '已加入 ✓';
  }
  setTimeout(() => { $('addWordBtn').textContent = '⭐ 加入生词本'; }, 1200);
});

// 生词本面板
$('wordbookBtn').addEventListener('click', () => {
  renderWordbook();
  $('wordbookPanel').style.display = 'flex';
});
$('closeWb').addEventListener('click', () => {
  $('wordbookPanel').style.display = 'none';
});

function renderWordbook() {
  const list = getWordbook();
  const wbList = $('wbList');
  if (!list.length) {
    wbList.innerHTML = '<div class="wb-empty">还没有生词<br>点词后点击「加入生词本」</div>';
    return;
  }
  wbList.innerHTML = '';
  list.forEach((item, i) => {
    const div = document.createElement('div');
    div.className = 'wb-item';
    div.innerHTML = `
      <div>
        <div class="wb-word">${item.word}</div>
        <div class="wb-phonetic">${item.phonetic || ''}</div>
      </div>
      <div class="wb-meaning">${item.meaning || ''}</div>
      <button class="btn-icon wb-speak">🔊</button>
      <button class="btn-icon wb-del">🗑</button>`;
    div.querySelector('.wb-speak').addEventListener('click', () => speak(item.word));
    div.querySelector('.wb-del').addEventListener('click', () => {
      const l = getWordbook();
      l.splice(i, 1);
      saveWordbook(l);
      renderWordbook();
    });
    div.querySelector('.wb-word').addEventListener('click', () => speak(item.word));
    wbList.appendChild(div);
  });
}

$('clearWb').addEventListener('click', () => {
  if (confirm('确定清空生词本？')) {
    saveWordbook([]);
    renderWordbook();
  }
});

$('exportWb').addEventListener('click', () => {
  const list = getWordbook();
  if (!list.length) return;
  const text = list.map(i => `${i.word}\t${i.phonetic}\t${i.meaning}`).join('\n');
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = '生词本.txt';
  a.click();
});

updateWbCount();
