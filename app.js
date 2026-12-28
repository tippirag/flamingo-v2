import {directTransport} from './direct-transport.js?v=20261204-production-direct';
import {startGoogleSignIn,takeGoogleCallback} from './google-oauth.js?v=20261203-authbridge';
import {createCamera} from './camera.js?v=20261210-scan';
import {extractItemCode,extractStoreScanCode,isStoreScanCode} from './ocr-code.js?v=20261210-scan';
import {inventoryCsv,csvName} from './csv.js';

const $ = id => document.getElementById(id);
const titles = {home:'オンライン商品管理', manual:'在庫手動更新', scan:'連続SCAN',
  locations:'ロケーション管理', shipping:'発送管理', cancellations:'キャンセル連絡', history:'処理履歴'};
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const normal = value => String(value).trim().toLowerCase().replace(/\s+/g,'');
const googleHost = typeof google !== 'undefined' && google.script?.run;
const pagesHost = Boolean(document.querySelector('meta[name="flamingo-pages"]'));
const bridge = pagesHost ? directTransport(document.querySelector('meta[name="flamingo-gas"]')?.content) : null;
let googleCallback = pagesHost ? takeGoogleCallback() : null;
let connected = !pagesHost;
let checkingSession = Boolean(bridge?.hasSession() || googleCallback?.credentials);
const shipmentDetails = new Map();
const selected = new Map();
const fmt = date => isNaN(Date.parse(date)) ? date : new Intl.DateTimeFormat('ja-JP',{
  timeZone:'Asia/Tokyo',dateStyle:'short',timeStyle:'short',
}).format(new Date(date));
let state, route, search = '', filter = '', draft = [], mode = 'off', busy = false;
let csvUrl;
let generation = 0;
let pendingRefresh;
let autoRefreshPaused = false;
const demoAccount = $('demo-store');
$('demo').hidden = Boolean(googleHost || pagesHost);
$('pages-connect').hidden = !pagesHost || checkingSession;
let manualText = '';
let csvFilename = '';
let archiveId = '';
let locationEdit;
let lastLocationChange = '';
const locationChoices = ['メンズ','レディース','ストック','天井ＤＰ','アクセ','帽子','自由入力'];
let feedback = {};
let navigation = 0;
let needsReconnect = false;
const reconnectable = error => error.reconnect || /AUTH_SESSION_(?:INVALID|EXPIRED)|ログインしているアカウント|認証が必要|ログインが必要|not authenticated|login required|authorization is required/i.test(error.message || '');

async function connect() {
  const button = $('google-connect');
  if (button.disabled || busy) return;
  button.disabled = true;
  camera.stop();
  generation++;
  try {
    const credentials = googleCallback?.credentials;
    if (!credentials) {
      const client = document.querySelector('meta[name="flamingo-oauth-client"]')?.content;
      const redirect = document.querySelector('meta[name="flamingo-oauth-redirect"]')?.content;
      message('Googleの認証画面へ移動します。');
      await startGoogleSignIn(client,redirect);
      return;
    }
    googleCallback = null;
    button.textContent = 'Googleで接続';
    state = null;
    render();
    message('店舗アクセスを確認しています。');
    await bridge.connect(credentials);
    connected = true;
    await refresh();
    needsReconnect = false;
    checkingSession = false;
    for (const key of Object.keys(feedback)) {
      if (feedback[key].reconnect) feedback[key] = {text:'再接続しました。もう一度操作してください。'};
    }
    $('pages-connect').hidden = true;
    $('direct-logout').hidden = false;
    message('');
    render();
  } catch (error) {
    connected = false;
    if (reconnectable(error)) bridge?.close();
    showConnectionOptions(error.message,true);
  } finally {
    button.disabled = false;
  }
}
if (pagesHost) $('google-connect').onclick = connect;

async function call(command,input = {}) {
  if (bridge) {
    try { return await bridge.request(command,input); }
    catch (error) {
      if (reconnectable(error)) disconnect('Google接続が切れました。再接続してください。');
      throw error;
    }
  }
  if (googleHost) throw Error('GitHub Pagesの店舗アプリから接続してください');
  const res = await fetch('/api',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({demo:demoAccount.value,command,input})});
  const result = await res.json();
  if (!res.ok) throw Error(result.error);
  return result;
}

function message(text,error = false) {
  const node = $('message');
  node.textContent = text;
  node.hidden = !text;
  node.classList.toggle('error',error);
}

function registeredScanCodes() {
  return new Set(state.locations.map(row => normal(row[0])));
}

function extractForStore(text) {
  return extractStoreScanCode(text,state.store,registeredScanCodes());
}

function readDraft() {
  try { return JSON.parse(sessionStorage.getItem('scan:'+state.store.id) || '[]'); }
  catch { return []; }
}
function drawDraft() {
  $('scan-list').innerHTML = draft.map((code,i) => '<li><div class="row-between"><code>'+escapeHtml(code)+
    '</code><div class="actions"><button class="secondary" data-act="scan-edit" data-id="'+i+'">修正</button>'+
    '<button class="secondary" data-act="scan-remove" data-id="'+i+'">削除</button></div></div></li>').join('');
  $('save-scan').disabled = busy || !draft.length;
  $('rescan').disabled = busy || !draft.length || !['running','paused'].includes(mode);
  if (!state) return;
  try { sessionStorage.setItem('scan:'+state.store.id,JSON.stringify(draft)); } catch {}
}

const camera = createCamera({
  video:$('video'), motionCanvas:$('motion'), ocrCanvas:$('ocr'),
  status:text => { $('camera-status').textContent = text; },
  extract:extractForStore,
  loadAssets:googleHost ? loadEmbeddedOcrAssets : undefined,
  assetBase:googleHost ? undefined : new URL('./vendor/',location.href).href,
  onMode:value => {
    mode = value;
    $('preview').hidden = value === 'off';
    $('start').disabled = value !== 'off';
    $('pause').disabled = !['running','paused'].includes(value);
    $('pause').textContent = value === 'paused' ? '再開' : '一時停止';
    $('stop').disabled = value === 'off';
    $('rescan').disabled = value === 'off' || value === 'loading' || !draft.length;
  },
  onError:text => { $('camera-status').textContent = text; },
  accept:code => {
    if (draft.includes(code) || state.queue.some(row => row[1] === code)) {
      $('camera-status').textContent = '登録済み：'+code;
      return false;
    }
    if (draft.length >= 60) {
      $('camera-status').textContent = '60件を蓄積してから読み取りを再開してください';
      return false;
    }
    draft.push(code);
    drawDraft();
    return true;
  },
});
$('ocr-test').hidden = !googleHost;
$('ocr-test').onclick = async () => {
  const button = $('ocr-test');
  const result = $('ocr-test-result');
  button.disabled = true;
  result.hidden = false;
  result.textContent = 'ダミー画像を認識中…';
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1000;
    canvas.height = 340;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle = '#000';
    ctx.font = 'bold 90px monospace';
    ctx.textAlign = 'center';
    ctx.fillText('M20261126',500,135);
    ctx.fillText('M002',500,250);
    const code = extractItemCode(await camera.recognizeTestImage(canvas));
    result.textContent = code === 'm20261126m002' ? 'OCR確認成功：'+code : 'OCR確認画像を読み取れませんでした。';
  } catch (error) {
    result.textContent = 'OCR確認エラー：'+(error.message || String(error));
  } finally {
    button.disabled = false;
  }
};

function clearPreparedCsv() {
  if (csvUrl) URL.revokeObjectURL(csvUrl);
  csvUrl = undefined;
  csvFilename = '';
  archiveId = '';
  if ($('csv-ready')) $('csv-ready').hidden = true;
}

function feedbackHtml(key) {
  const value = feedback[key];
  if (!value) return '';
  return '<p class="operation-result '+(value.error ? 'operation-error' : '')+'">'+escapeHtml(value.text)+'</p>'+
    (value.link && /^https:\/\/drive\.google\.com\/drive\/folders\/[\w-]+$/.test(value.link)
      ? '<p><a href="'+escapeHtml(value.link)+'" target="_blank" rel="noopener noreferrer">保存先フォルダを開く</a></p>' : '')+
    (value.reconnect ? action('Googleに再接続','reconnect') : '');
}
function slot(key) {
  return '<div data-feedback="'+escapeHtml(key)+'" role="status">'+feedbackHtml(key)+'</div>';
}
function setFeedback(key,text,error = false,reconnect = false,link) {
  feedback[key] = {...feedback[key],text,error,reconnect,link};
  document.querySelectorAll('[data-feedback]').forEach(node => {
    if (node.dataset.feedback === key) node.innerHTML = feedbackHtml(key);
  });
  if (key === 'scan-add') $('scan-add-status').innerHTML = feedbackHtml(key);
}
const lines = value => String(value || '').split(/\r\n|\r|\n/).map(line => line.trim()).filter(Boolean);

$('start').onclick = () => camera.start();
$('pause').onclick = () => camera.pause();
$('stop').onclick = () => camera.stop();
$('rescan').onclick = () => {
  if (!draft.length || busy) return;
  draft.pop(); drawDraft(); camera.rearm();
};
addEventListener('pagehide',() => camera.stop());

const action = (label,act,id='',cls='secondary') =>
  '<button type="button" class="'+cls+'" data-act="'+act+'" data-id="'+escapeHtml(id)+'">'+label+'</button>';
const panel = content => '<div class="panel">'+content+'</div>';
const input = (name,value = '') => '<input name="'+name+'" value="'+escapeHtml(value)+'" autocomplete="off">';
const statusTag = status => '<span class="flag '+(status === '発送可能' ? '' : 'hold')+'">'+escapeHtml(status)+'</span>';

const detail = (label,value) => '<div class="details"><strong>'+label+'</strong> '+escapeHtml(value || '—')+'</div>';

function insertResults(cards,prefix,keys) {
  const visible = new Set(keys.map(key => prefix+key));
  for (const [key,item] of Object.entries(feedback)) {
    if (key.startsWith(prefix) && !visible.has(key) && Number.isInteger(item.position)) {
      cards.splice(Math.max(0,item.position),0,panel('<strong>'+escapeHtml(key.slice(prefix.length))+'</strong>'+slot(key)));
    }
  }
}

function matchingLocations() {
  const query = search.trim().toLowerCase();
  return state.locations.filter(([code,location]) =>
    code === lastLocationChange || normal(code).includes(normal(query)) || String(location || '').toLowerCase().includes(query));
}

function locationEditor(code) {
  if (locationEdit?.code !== code) return action('ロケーション変更','start-location',code);
  const edit = locationEdit;
  const options = locationChoices.map(value => '<option'+(edit.choice === value ? ' selected' : '')+'>'+value+'</option>');
  return '<form id="location-change-form"><label for="location-choice">変更先</label><select id="location-choice">'+
    options.join('')+'</select>'+(edit.choice === '自由入力'
      ? '<label for="location-free">ロケーション番号</label><input id="location-free" maxlength="120" value="'+escapeHtml(edit.text)+'" required>' : '')+
    '<div class="actions"><button>変更を保存</button>'+action('キャンセル','cancel-location')+'</div></form>';
}

function codDisplayValue(order) {
  const text = value => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const hasValue = value => Boolean(value.trim()) && value.trim() !== '未入力';
  const amount = text(order.codAmount);
  const notice = text(order.notice);
  const label = /(?:代金引換額|代引(?:き)?(?:金額|額))[ \t]*[：:]/;
  const match = label.exec(notice);
  const fallback = match ? notice.slice(match.index + match[0].length) : '';
  const value = hasValue(amount) ? amount : fallback;
  if (!hasValue(value)) return '';
  const numeric = /^\s*([0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:円)?\s*$/.exec(value.normalize('NFKC'));
  return numeric ? numeric[1].replace(/,/g,'').replace(/^0+(?=\d)/,'').replace(/\B(?=(\d{3})+(?!\d))/g,',')+'円' : value;
}

function paymentBox(order) {
  if (!order.cod) return order.notice ? '<p class="comment">決済注意事項<br>'+escapeHtml(order.notice)+'</p>' : '';
  const total = codDisplayValue(order);
  return '<div class="comment"><strong>代金引換で発送してください</strong>'+
    (total ? '<strong class="cod-total" style="white-space:pre-wrap">'+escapeHtml(total)+'</strong>' : '<p class="operation-error">代金引換額：未入力</p>')+
    '<p>必ずコレクト伝票を使用してください</p></div>';
}

function prepareDownload(result,id = '') {
  clearPreparedCsv();
  const bytes = result.base64 ? Uint8Array.from(atob(result.base64), char => char.charCodeAt(0)) : inventoryCsv(result.codes);
  csvUrl = URL.createObjectURL(new Blob([bytes],{type:'text/csv;charset=Shift_JIS'}));
  csvFilename = result.filename || csvName();
  archiveId = id;
}

// 発送管理の表示専用。社内基準の列順は 3rd・仙台・福岡。
const shippingDays = [
  ['北海道', 2,2,3],
  ['青森県 岩手県 宮城県 秋田県 山形県 福島県', 1,1,2], // 東北
  ['東京都 神奈川県 埼玉県 千葉県 茨城県 栃木県 群馬県 山梨県', 1,1,2], // 関東
  ['新潟県 長野県', 1,1,2], // 信越
  ['富山県 石川県 福井県', 1,2,2], // 北陸
  ['静岡県 愛知県 岐阜県 三重県', 1,2,2], // 中部
  ['滋賀県 京都府 大阪府 兵庫県 奈良県 和歌山県', 1,2,1], // 関西
  ['鳥取県 島根県 岡山県 広島県 山口県', 2,2,1], // 中国
  ['徳島県 香川県 愛媛県 高知県', 2,2,1], // 四国
  ['福岡県 佐賀県 長崎県 熊本県 大分県 宮崎県 鹿児島県', 2,2,1], // 九州
  ['沖縄県', 2,3,2] // 本島
];

// 離島の代表的な郵便番号・地名。全国の全住所を保証するものではない。
function islandDestination(postal,address) {
  return /^(?:04314|09704|09712|1000[1-6]|1001[1-7]|1002[12]|952|685|6840[34]|817|8115|853|8574|8913|894|906|907|9013[1-9])/.test(postal) ||
    /離島|利尻郡|礼文郡|奥尻郡|羽幌町(天売|焼尻)|石巻市(田代浜|網地浜)|塩竈市浦戸|酒田市飛島/.test(address) ||
    /東京(都)?(大島町|利島村|新島村|神津島村|三宅|御蔵島村|八丈|青ヶ島村|小笠原村)|佐渡市|粟島浦村|輪島市海士町|熱海市初島/.test(address) ||
    /一色町佐久島|南知多町(日間賀島|篠島)|姫路市家島町|隠岐郡|笠岡市(白石島|北木島町)|大崎上島町|尾道市百島町|萩市見島|下関市六連島/.test(address) ||
    /小豆郡|直島町|丸亀市本島町|越智郡上島町|松山市中島|宗像市大島|福岡市西区小呂島|唐津市(高島|神集島)|対馬市|壱岐市|五島市|南松浦郡|小値賀町|佐世保市宇久町|姫島村/.test(address) ||
    /奄美市|西之表市|鹿児島(県)?(大島郡|熊毛郡|鹿児島郡)|屋久島町|種子島|薩摩川内市(上甑町|下甑町|里町|鹿島町)|石垣市|宮古島市|八重山郡|宮古郡|久米島町|座間味村|渡嘉敷村|粟国村|渡名喜村|[南北]大東村|伊江村|伊平屋村|伊是名村|勝連津堅|知念久高/.test(address);
}

const shippingDayMs = 86400000;
const todayInJapan = () => Math.floor((Date.now()+9*3600000)/shippingDayMs);
let displayedShippingDay;

function requestedDay(text) {
  if (/^(お届け)?(日付|日時|日)?(指定|希望)(なし|無し|しない)$|^[-ー]+$/.test(text)) return null;
  const parts = text.replace(/^(\d{4})(\d{2})(\d{2})$/,'$1-$2-$3')
    .match(/^(\d{4})[年\/.-](\d{1,2})[月\/.-](\d{1,2})日?(?:\([日月火水木金土]\))?$/);
  if (!parts) return NaN;
  const [,y,m,d] = parts.map(Number);
  const date = new Date(Date.UTC(y,m-1,d));
  return date.getUTCFullYear()===y && date.getUTCMonth()===m-1 && date.getUTCDate()===d
    ? date.getTime()/shippingDayMs : NaN;
}

function departureDetail(order,storeId,today) {
  if (order.status!=='発送可能') return detail('出荷予定日','発送保留中');
  const link = '<a href="https://date.kuronekoyamato.co.jp/date/Takkyubin" target="_blank" rel="noopener noreferrer">ヤマト運輸の配達日数</a>';
  const display = (label,color='inherit',note='',after='') => '<div class="details"><strong>出荷予定日</strong> '+
    '<strong style="color:'+color+'">'+escapeHtml(label)+'</strong>'+escapeHtml(note)+'　'+link+after+'</div>';
  const check = island => display(island?'出荷日要確認（離島）':'出荷日要確認','#805000','',
    'を調べ、指定日時に間に合うように発送してください。');
  // 明細に空欄がある場合は、同じ受注・店舗内の値を使う。矛盾があれば確定しない。
  const distinct = (key,parse=v=>v) => [...new Set(order.items.map(item=>String(item[key]??'')
    .normalize('NFKC').replace(/\s/g,'')).filter(Boolean).map(parse))];
  const dates = distinct('desiredDate',requestedDay);
  const addresses = distinct('region');
  const postals = distinct('postal',v=>v.replace(/[-ー]/g,''));
  if (addresses.some(a=>islandDestination('',a)) || postals.some(z=>/^\d{7}$/.test(z) && islandDestination(z,''))) return check(true);
  if (!dates.length || (dates.length===1 && dates[0]===null)) return detail('出荷予定日','通常発送');
  if (dates.length!==1 || !Number.isFinite(dates[0]) || addresses.length!==1 || postals.length!==1 ||
      !/^(?!000)\d{7}$/.test(postals[0])) return check(false);
  const region = shippingDays.find(([names])=>names.split(' ').some(name=>addresses[0].startsWith(name)));
  const column = ['3rd','sendai','fukuoka'].indexOf(storeId)+1;
  if (!region || !column) return check(false);
  const day = dates[0]-region[column];
  const date = new Date(day*shippingDayMs);
  const md = (date.getUTCMonth()+1)+'月'+date.getUTCDate()+'日（'+'日月火水木金土'[date.getUTCDay()]+'）';
  const label = day<today?'出荷期限超過':day===today?'本日出荷':day===today+1?'明日出荷':'';
  const timed = distinct('desiredTime').some(v=>!/^(お届け)?(時間帯?)?指定(なし|無し|しない)$|^[-ー]+$/.test(v));
  return display(label?label+'　'+md:md+'出荷',day<today?'#b42318':day===today?'#b54c00':'inherit',
    timed?'　時間指定あり（目安・要確認）':'');
}

function render() {
  if (!state) return;
  $('store').textContent = state.store.name+'店';
  $('title').textContent = titles[route];
  $('camera-panel').hidden = route !== 'scan';
  const screen = $('screen');
  if (route === 'home') {
    const possible = state.shipments.filter(order => order.status === '発送可能').length;
    screen.innerHTML = '<div class="grid stats"><a class="card stat" href="#shipping">発送可能<strong>'+possible+
      '件</strong></a><a class="card stat" href="#shipping">発送保留<strong>'+(state.shipments.length-possible)+
      '件</strong></a></div><nav class="grid" aria-label="業務メニュー">'+Object.entries(titles).slice(1)
      .map(([id,label]) => {
        const count = id === 'cancellations' ? (state.cancellations || []).reduce((sum,group)=>sum+group.items.length,0) : 0;
        const badge = id === 'cancellations' ? '<span'+(count ? ' class="operation-error"' : '')+'>（未処理 '+count+'件）</span>' : '';
        return '<a class="card" href="#'+id+'"><strong>'+label+'</strong>'+badge+'</a>';
      }).join('')+'</nav>';
  }
  if (route === 'manual' || route === 'scan') {
    if (route === 'scan') drawDraft();
    screen.innerHTML = (route === 'manual' ? panel('<form id="add-form"><label for="product-code">品番（1行につき1品番）</label>'+
      '<textarea id="product-code" name="code" rows="5" required autocapitalize="none" spellcheck="false">'+escapeHtml(manualText)+'</textarea>'+
      '<p id="product-count">'+lines(manualText).length+'件</p><button>リストに一括追加</button>'+slot('manual-add')+'</form>') : '')+
      panel('<h2>在庫変更リスト（'+state.queue.length+'件）</h2><div class="actions">'+action('全選択','all')+action('選択解除','none')+
       '<button data-act="csv">CSV生成・Drive保存<span id="csv-count">（'+selected.size+'件）</span></button>'+
      action('選択分を削除','remove-selected')+'</div>' +slot('csv')+
      '<p class="muted">CSVは店舗のDriveに保存されます。futureshopにはPCから手動でアップロードしてください。</p>'+
      (state.queue.length ? state.queue.map(row => '<div class="row-between"><label class="inline">'+
        '<input type="checkbox" data-select="'+escapeHtml(row[0])+'" '+(selected.has(row[0]) ? 'checked' : '')+'>'+
        '<code>'+escapeHtml(row[1])+'</code> '+escapeHtml(row[2])+'</label>'+
        (row[3] === 'Drive保存待ち' ? '<p class="comment">Drive保存待ち。同じグループを選択して再試行してください。</p>' :
          '<div class="actions">'+action('修正','edit',row[0])+action('削除','remove',row[0])+'</div>'+
          (row[6] ? '<p class="comment">'+escapeHtml(row[6])+'</p>' : ''))+slot('queue:'+row[0])+'</div>').join('') : '<p>蓄積された品番はありません。</p>')+
      Object.keys(feedback).filter(key => key.startsWith('queue:') && !state.queue.some(row => 'queue:'+row[0] === key))
        .map(slot).join(''));
  }
  if (route === 'locations') {
    const matches = matchingLocations();
    const cards = matches.map(([code,location]) => panel('<h2>'+escapeHtml(code)+'</h2>'+
      detail('ロケーション番号',location)+action('削除','delete-location',code,'secondary')+locationEditor(code)+slot('loc:'+code)));
    insertResults(cards,'loc:',matches.map(row => row[0]));
    screen.innerHTML = panel('<form id="location-search"><label for="search-code">品番・ロケーション番号で検索</label>'+
      '<div class="actions"><input id="search-code" name="query" value="'+escapeHtml(search)+'"><button>検索</button></div>'+slot('search')+'</form>')+
      (cards.join('') || panel('<p>該当する品番がありません。</p>'));
  }
  if (route === 'shipping') {
    displayedShippingDay = todayInJapan();
    const cards = state.shipments.map(order => {
      const header = order.items.find(item => item.surname || item.given) || order.items[0];
      const items = order.items.map(item => '<div class="shipment-item">'+detail('商品名',item.name)+
        '<p>商品番号 <a href="https://www.flamingo-online.jp/p/search?keyword='+encodeURIComponent(item.code)+
        '" target="_blank" rel="noopener noreferrer">'+escapeHtml(item.code)+'</a></p>'+
        detail('ロケーション番号',item.location)+
        (item.comment ? '<p class="comment">ECコメント<br>'+escapeHtml(item.comment)+'</p>' : '')+'</div>').join('');
      return panel('<div class="row-between"><h2>受注コード '+escapeHtml(order.id)+'</h2>'+statusTag(order.status)+'</div>'+
        '<dl>'+detail('注文者名',[header.surname,header.given].filter(Boolean).join(' '))+
        detail('郵便番号',header.postal)+detail('住所',header.region)+detail('決済方法',order.payment || header.payment)+
        detail('連絡日',header.date)+detail('お届け希望日',header.desiredDate)+detail('お届け希望時間',header.desiredTime)+
        departureDetail(order,state.store.id,displayedShippingDay)+'</dl>'+paymentBox(order)+items+
        '<button type="button" data-act="ship" data-id="'+escapeHtml(order.id)+'" '+(order.status !== '発送可能' ? 'disabled' : '')+'>発送完了</button>'+
        slot('ship:'+order.id));
    });
    if (!cards.length) cards.push(panel('<p>発送待ちはありません。</p>'));
    insertResults(cards,'ship:',state.shipments.map(order => order.id));
    screen.innerHTML = cards.join('');
  }
  if (route === 'cancellations') {
    const groups = state.cancellations || [];
    screen.innerHTML = groups.length ? groups.map(group=>panel(
      '<h2>受注番号 '+escapeHtml(group.order)+'</h2><ul>'+
      group.items.map(item=>'<li>'+escapeHtml(item.name)+' ／ <code>'+escapeHtml(item.code)+'</code>'+
        '<br>'+detail('キャンセル連絡日時',fmt(item.at))+detail('ECコメント',item.comment)+'</li>').join('')+
      '</ul>'+action('処理済みにする','cancel-complete',group.order)+slot('cancel:'+group.order)
    )).join('') : panel('<p>未処理のキャンセル連絡はありません。</p>');
  }
  if (route === 'history') {
    const type = row => row[2] === '在庫更新' ? '在庫変更CSV出力' : row[2];
    const rows = state.history.filter(row => !filter || type(row) === filter);
    screen.innerHTML = '<nav class="actions" aria-label="履歴の種類">'+
      ['', '在庫変更CSV出力','発送完了','発送取消','キャンセル対応','ロケーション削除','ロケーション変更'].map(value =>
        '<button type="button" data-act="filter" data-id="'+value+'" aria-pressed="'+(value === filter)+'">'+(value || 'すべて')+'</button>').join('')+
      '</nav>'+(rows.length ? rows.map(row => panel('<h2>'+escapeHtml(type(row))+'</h2>'+
        detail('処理日時',fmt(row[0]))+
        (row[12] ? Object.entries({受注番号:row[12].order,商品名:row[12].name,品番:row[12].code,
          処理店舗:row[12].store,処理担当アカウント:row[12].actor}).map(([key,value])=>detail(key,value)).join('') :
          row[11] ? shipmentHistoryCard(row) :
          detail('件数',row[5])+'<p class="result">'+escapeHtml(String(row[4]).split(/,\s*/).join('\n'))+'</p>')+
        '<p class="operation-result '+(row[7] ? 'operation-error' : '')+'">'+escapeHtml(row.slice(6,10).filter(Boolean).join('\n'))+'</p>'+
        (row[10] ? action('CSVを再ダウンロード','download-csv',row[10])+slot('download:'+row[10])+
          (archiveId === row[10] && csvUrl ? '<p><a class="button" href="'+escapeHtml(csvUrl)+'" download="'+
            escapeHtml(csvFilename)+'">CSVをダウンロード</a></p>' : '') : '') )).join('') :
      panel('<p>処理履歴はありません。</p>'));
  }
}

function shipmentHistoryCard(row) {
  const key = JSON.stringify([row[0],row[11]]);
  const saved = shipmentDetails.get(key);
  const head = detail('受注番号',row[11])+detail('発送商品点数',row[5]);
  if (!saved?.data) {
    return head+action(saved?.loading ? '読み込み中…' : '発送明細を表示','shipment-details',key)+
      (saved?.error ? '<p class="operation-error" role="status">'+escapeHtml(saved.error)+'</p>' : '');
  }
  const data = saved.data;
  return head+detail('お客様名',data.customer || '記録なし')+
    (data.legacyUnavailable ? '<p>発送当時の商品名の記録がありません。</p><p class="result">'+escapeHtml(data.codes)+'</p>' :
      '<ul>'+data.items.map(item => '<li>'+escapeHtml(item.name || '商品名の記録なし')+'<br><code>'+escapeHtml(item.code)+'</code></li>').join('')+'</ul>');
}

async function loadShipmentDetails(key) {
  if (shipmentDetails.get(key)?.loading) return;
  const row = state.history.find(item => item[11] && JSON.stringify([item[0],item[11]]) === key);
  if (!row) return;
  const current = generation;
  shipmentDetails.set(key,{loading:true});
  render();
  try {
    const data = await call('shipmentDetails',{at:row[0],order:row[11],expectedStore:state.store.id});
    if (current === generation) shipmentDetails.set(key,{data});
  } catch(error) {
    if (current === generation) shipmentDetails.set(key,{error:error.message});
  }
  if (current === generation && route === 'history') render();
}

function refresh({quiet = false} = {}) {
  const current = generation;
  if (pendingRefresh?.generation === current) {
    if (!quiet) pendingRefresh.quiet = false;
    return pendingRefresh.promise;
  }
  const request = {generation:current,quiet};
  request.promise = (async () => {
    const data = await call('get');
    if (generation === current) {
      autoRefreshPaused = false;
      applyRefresh(data,request.quiet);
    }
  })().finally(() => {
    if (pendingRefresh === request) pendingRefresh = undefined;
  });
  pendingRefresh = request;
  return request.promise;
}

function applyRefresh(data,quiet) {
  const sameStore = state?.store.id === data.store.id;
  if (quiet && sameStore && ['product-code','search-code'].includes(document.activeElement?.id)) return;
  const paint = !quiet || !state || JSON.stringify(state) !== JSON.stringify(data);
  // 既存の自動更新で日付をまたいだ時のみ、同じ受注内容でも再描画する。
  if (quiet && !paint && !(route==='shipping' && displayedShippingDay!==todayInJapan())) return;
  const changedStore = state?.store.id !== data.store.id;
  state = data;
  if (changedStore) {
    shipmentDetails.clear();
    camera.stop();
    selected.clear();
    manualText = '';
    lastLocationChange = '';
    locationEdit = undefined;
    search = '';
    feedback = {};
    clearPreparedCsv();
    draft = readDraft();
  }
  for (const [id,version] of selected) if (!state.queue.some(row => row[0] === id && row[5] === version)) selected.delete(id);
  render();
}

async function run(command,input,after,key) {
  if (busy) return;
  if (needsReconnect && pagesHost) {
    setFeedback(key,'Googleに再接続してから、もう一度操作してください。',true,true);
    return;
  }
  const current = navigation;
  busy = true;
  $('screen').setAttribute('aria-busy','true');
  demoAccount.disabled = true;
  drawDraft();
  const position = command === 'ship' ? state.shipments.findIndex(item => item.id === input.order)
    : command === 'deleteLocation' ? matchingLocations().findIndex(row => row[0] === input.code) : -1;
  feedback[key] = {position};
  setFeedback(key,'処理中…');
  const expectedStore = state?.store.id;
  let refreshAfter = false;
  try {
    if (pendingRefresh?.generation === generation) await pendingRefresh.promise.catch(() => {});
    if (state?.store.id !== expectedStore) throw Error('所属店舗が変更されました。もう一度選び直してください。');
    const result = await call(command,{...input,expectedStore});
    if (after) after(result);
    refreshAfter = command !== 'downloadCsv';
    if (navigation === current) {
      const status = command === 'saveCsv'
        ? ['CSVの保存が完了しました。','保存先店舗：'+result.storeName,'ファイル名：'+result.filename,
          '保存件数：'+result.count+'件','futureshopへのアップロードは未実施です。',
          result.deletion ? 'ロケーション：'+result.deletion : ''].filter(Boolean).join('\n')
        : result.message || 'ファイルを取得しました。ダウンロードできます。';
      setFeedback(key,status,Boolean(result.failed?.length),false,result.folderUrl);
      render();
    } else if (command === 'csv' || command === 'downloadCsv') clearPreparedCsv();
  } catch (error) {
    if (['saveCsv','ship','cancelComplete'].includes(command)) refreshAfter = true;
    const auth = pagesHost && reconnectable(error);
    if (auth) needsReconnect = true;
    if (navigation === current) setFeedback(key,auth ? 'Googleに再接続してから、もう一度操作してください。' :
      (error.message || String(error)),true,auth);
  } finally {
    $('screen').removeAttribute('aria-busy');
    busy = false;
    demoAccount.disabled = false;
    drawDraft();
    if (connected && (refreshAfter || navigation !== current)) {
      refresh().catch(error => {
        if (pagesHost && reconnectable(error)) needsReconnect = true;
        if (navigation === current && refreshAfter) {
          const previous = feedback[key];
          setFeedback(key,(previous?.text ? previous.text+'\n' : '')+'一覧を更新できませんでした。画面を開き直すと再取得できます。',true,needsReconnect,previous?.link);
        }
      });
    }
  }
}

$('save-scan').onclick = () => {
  camera.stop();
  const snapshot = draft.slice();
  run('add',{codes:snapshot,source:'SCAN'},result => {
    const failed = new Set((result.failed || []).map(item => normal(item.code)));
    draft = draft.filter(code => !snapshot.includes(code) || failed.has(code));
    drawDraft();
  },'scan-add');
};

document.addEventListener('input',event => {
  if (event.target.id === 'location-free' && locationEdit) { locationEdit.text = event.target.value; return; }
  if (event.target.id === 'search-code') { search = event.target.value; return; }
  if (event.target.id !== 'product-code') return;
  manualText = event.target.value;
  $('product-count').textContent = lines(manualText).length+'件';
});
document.addEventListener('submit', event => {
  const form = event.target;
  if (!['add-form','location-search','location-change-form'].includes(form.id)) return;
  event.preventDefault();
  if (busy) return;
  if (form.id === 'location-change-form' && locationEdit) {
    const edit = locationEdit;
    const value = edit.choice === '自由入力' ? edit.text : edit.choice;
    run('changeLocation',{code:edit.code,value,previous:edit.previous},result => {
      const row = state.locations.find(item => item[0] === edit.code);
      if (row) row[1] = result.location;
      lastLocationChange = edit.code;
      locationEdit = undefined;
    },'loc:'+edit.code);
    return;
  }
  const data = Object.fromEntries(new FormData(form));
  if (form.id === 'add-form') {
    const codes = lines(data.code);
    if (!codes.length) { setFeedback('manual-add','品番を入力してください',true); return; }
    manualText = data.code;
    const originalText = manualText;
    run('add',{codes,source:'手動'},result => {
      if (manualText === originalText) manualText = (result.failed || []).map(item => item.code).join('\n');
    },'manual-add');
  }
  if (form.id === 'location-search') {
    search = data.query;
    lastLocationChange = '';
    render();
    refresh().catch(error => setFeedback('search',error.message,true,pagesHost && reconnectable(error)));
  }
});
document.addEventListener('change',event => {
  const node = event.target;
  if (node.id === 'location-choice' && locationEdit) { locationEdit.choice = node.value; render(); return; }
  if (node.dataset.select) {
    const row = state.queue.find(item => item[0] === node.dataset.select);
    if (row?.[3] === 'Drive保存待ち') {
      const group = state.queue.filter(other => other[3] === row[3] && other[6] === row[6]);
      if (node.checked) {
        selected.clear();
        for (const entry of group) selected.set(entry[0],entry[5]);
      } else for (const entry of group) selected.delete(entry[0]);
      render();
      return;
    }
    if (node.checked && row) {
      for (const entry of state.queue) if (entry[3] === 'Drive保存待ち') selected.delete(entry[0]);
      selected.set(row[0],row[5]);
    } else selected.delete(node.dataset.select);
    render();
  }
});
document.addEventListener('click',event => {
  const button = event.target.closest('[data-act]');
  if (!button || busy || !state) return;
  const {act,id} = button.dataset;
  if (act === 'reconnect') { connect(); return; }
  if (act === 'shipment-details') { loadShipmentDetails(id); return; }
  if (act === 'filter') { filter = id; render(); return; }
  const row = state.queue.find(item => item[0] === id);
  if (act === 'scan-edit') {
    const value = prompt('品番を修正',draft[Number(id)]);
    if (value === null) return;
    const code = normal(value);
    if (!code || !isStoreScanCode(code,state.store,registeredScanCodes()) || state.queue.some(row => row[1] === code) ||
        draft.some((item,i) => i !== Number(id) && item === code)) { setFeedback('scan-add','品番または重複を確認してください',true); return; }
    const previous = draft[Number(id)];
    draft[Number(id)] = code; drawDraft(); camera.afterEdit(previous);
  }
  if (act === 'scan-remove') { draft.splice(Number(id),1); drawDraft(); camera.afterDelete(); }
  if (act === 'all' || act === 'none') {
    selected.clear();
    if (act === 'all') {
      const fresh = state.queue.filter(row => row[3] !== 'Drive保存待ち');
      const batch = fresh.length ? fresh : state.queue.filter(row => row[6] === state.queue[0]?.[6]);
      for (const row of batch) selected.set(row[0],row[5]);
    }
    render();
  }
  if (act === 'edit' && row) {
    const code = prompt('品番を修正',row[1]);
    if (code !== null) run('edit',{id,version:row[5],code},null,'queue:'+id);
  }
  if (act === 'remove' && row && confirm(row[1]+' を取り消しますか？')) run('remove',{id,version:row[5]},null,'queue:'+id);
  if (act === 'ship' && confirm(id+' を自店舗の発送完了として記録しますか？')) {
    const group = state.shipments.find(item=>item.id===id);
    if (group) run('ship',{order:id,items:group.items.map(item=>item.code)},null,'ship:'+id);
  }
  if (act === 'cancel-complete') {
    const group = (state.cancellations || []).find(item=>item.order===id);
    if (group && confirm(id+' の '+group.items.length+' 商品を処理済みにしますか？')) {
      run('cancelComplete',{order:id,ids:group.items.map(item=>item.id)},null,'cancel:'+id);
    }
  }
  if (act === 'delete-location' && confirm(id+' のロケーションを例外対応として削除しますか？')) run('deleteLocation',{code:id},null,'loc:'+id);
  if (act === 'start-location') {
    const previous = state.locations.find(item => item[0] === id)?.[1] || '';
    const choice = locationChoices.slice(0,-1).includes(previous) ? previous : '自由入力';
    locationEdit = {code:id,previous,choice,text:previous};
    render();
  }
  if (act === 'cancel-location') { locationEdit = undefined; render(); }
  if (act === 'download-csv') {
    run('downloadCsv',{id},result => prepareDownload(result,id),'download:'+id);
  }
  if (act === 'csv' || act === 'remove-selected') {
    const items = Array.from(selected,([id,version]) => ({id,version}));
    if (!items.length) { setFeedback('csv','対象品番を選択してください',true); return; }
    if (act === 'remove-selected' && !confirm(items.length+'件を在庫変更リストから削除しますか？')) return;
    if (act === 'csv') clearPreparedCsv();
    run(act === 'csv' ? 'saveCsv' : 'removeSelected',{items},() => {
      const removed = new Set(items.map(item => item.id));
      state.queue = state.queue.filter(row => !removed.has(row[0]));
      for (const {id} of items) selected.delete(id);
    },'csv');
  }
});

function navigate() {
  const key = location.hash.slice(1);
  navigation++;
  lastLocationChange = '';
  locationEdit = undefined;
  feedback = {};
  $('scan-add-status').replaceChildren();
  message('');
  route = Object.prototype.hasOwnProperty.call(titles,key) ? key : 'home';
  camera.stop();
  clearPreparedCsv();
  render();
  if (connected && !busy) refresh().catch(error => message(error.message,true));
  if (!connected) $('title').textContent = checkingSession ? '接続中…' : 'Googleに接続してください';
}
demoAccount.onchange = () => {
  generation++;
  state = null;
  search = '';
  selected.clear();
  $('screen').replaceChildren();
  $('camera-panel').hidden = true;
  navigate();
};
addEventListener('hashchange',navigate);
setInterval(() => {
  if (state && connected && !busy && !pendingRefresh && !needsReconnect && !autoRefreshPaused && !document.hidden &&
      (['shipping','home','cancellations'].includes(route))) refresh({quiet:true}).catch(error => {
    autoRefreshPaused = true;
    if (pagesHost && reconnectable(error)) needsReconnect = true;
  });
},8000);
function disconnect(text) {
  generation++;
  connected = false;
  checkingSession = false;
  needsReconnect = true;
  bridge.close();
  state = null;
  draft = [];
  selected.clear();
  shipmentDetails.clear();
  manualText = search = '';
  feedback = {};
  clearPreparedCsv();
  camera.stop();
  $('scan-list').replaceChildren();
  $('screen').replaceChildren();
  $('store').textContent = 'FLAMINGO ONLINE';
  $('title').textContent = 'Googleに接続してください';
  $('camera-panel').hidden = true;
  $('direct-logout').hidden = true;
  showConnectionOptions(text);
}

function showConnectionOptions(text,error = false) {
  checkingSession = false;
  const saved = bridge.hasSession();
  $('title').textContent = saved ? '接続を確認できません' : 'Googleに接続してください';
  $('google-connect').hidden = saved;
  $('restore-retry').hidden = !saved;
  $('pages-connect').hidden = false;
  message(text,error);
}

async function restoreConnection() {
  if (connected) return;
  if (!bridge.hasSession()) { showConnectionOptions('Googleで接続してください。'); return; }
  checkingSession = true;
  $('pages-connect').hidden = true;
  $('title').textContent = '接続中…';
  try {
    await refresh();
    connected = true;
    checkingSession = false;
    needsReconnect = false;
    $('pages-connect').hidden = true;
    $('direct-logout').hidden = false;
    message('');
  } catch (error) {
    showConnectionOptions(error.message,true);
  }
}

navigate();
if (pagesHost) {
  $('restore-retry').onclick = restoreConnection;
  $('direct-logout').onclick = () => disconnect('ログアウトしました。');
  $('direct-probe').onclick = async () => {
    try { await bridge.probe(); message('直接POST応答を受信しました。'); }
    catch (error) { message(error.message,true); }
  };
  document.addEventListener('visibilitychange',() => {
    if (!document.hidden && connected && !busy) refresh({quiet:true}).catch(error => message(error.message,true));
  });
  if (googleCallback?.credentials) {
    connect();
  } else if (googleCallback?.error) {
    message(googleCallback.error,true);
  } else if (bridge.hasSession()) {
    restoreConnection();
  } else {
    message('店舗アプリを利用するには「Googleで接続」をタップしてください。');
  }
}
