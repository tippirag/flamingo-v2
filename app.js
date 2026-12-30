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
    '<p style="color:#b42318;font-weight:bold;margin:.4em 0">内消費税額等を必ず手動で0円にしてください。</p>'+
    '<p>必ずコレクト伝票を使用してください</p></div>';
}

function prepareDownload(result,id = '') {
  clearPreparedCsv();
  const bytes = result.base64 ? Uint8Array.from(atob(result.base64), char => char.charCodeAt(0)) : inventoryCsv(result.codes);
  csvUrl = URL.createObjectURL(new Blob([bytes],{type:'text/csv;charset=Shift_JIS'}));
  csvFilename = result.filename || csvName();
  archiveId = id;
}

// 発送管理の画面表示専用。業務データ、GAS、発送処理は変更しない。
// 2026-12-28 発送としてヤマト運輸公式検索で照会した代表郵便番号の実測値。
// [都道府県, 市区町村, 郵便番号, 3rd, 仙台, 福岡] の順。
// [最短日数, 最短指定枠の開始時刻]。null は未照会（推測しない）。
// 一般宅急便。日付・地域・受付締切・天候等で異なるため、すべて目安として表示する。
const shippingEvidence = [
  ['北海道','札幌市','0600001',[2,8],[2,8],[2,8]],
  ['北海道','函館市','0400063',null,[1,14],null],
  ['青森県','青森市','0300801',[1,14],[1,8],[2,8]],
  ['宮城県','仙台市','9800021',[1,8],[1,8],[2,8]],
  ['東京都','千代田区','1000001',[1,8],[1,8],[2,8]],
  ['新潟県','新潟市','9500088',[1,8],[1,8],[2,8]],
  ['富山県','富山市','9300001',[1,8],[1,14],[2,8]],
  ['静岡県','静岡市','4200851',null,[1,14],[2,8]],
  ['愛知県','名古屋市','4600008',[1,8],[1,14],[1,14]],
  ['大阪府','大阪市','5300001',[1,8],[1,14],[1,8]],
  ['和歌山県','和歌山市','6408154',[1,14],null,[1,14]],
  ['広島県','広島市','7300011',[2,8],[2,8],[1,8]],
  ['高知県','高知市','7800870',[2,8],[2,8],[1,14]],
  ['福岡県','福岡市','8100041',[2,8],[2,8],[1,8]],
  ['沖縄県','那覇市','9000015',[2,8],[2,8],[2,8]]
];

// 代表地域を照合した範囲。同一都道府県も全郵便番号の照合ではない。
// 未照会の都道府県には同じ地域で確認した最も余裕のある値を参考表示する。
const shippingRegions = [
  '北海道',
  '青森県 岩手県 秋田県',
  '宮城県 山形県 福島県',
  '東京都 神奈川県 埼玉県 千葉県 茨城県 栃木県 群馬県 山梨県',
  '新潟県 長野県',
  '富山県 石川県 福井県',
  '静岡県 愛知県 岐阜県 三重県',
  '滋賀県 京都府 大阪府 兵庫県 奈良県 和歌山県',
  '鳥取県 島根県 岡山県 広島県 山口県',
  '徳島県 香川県 愛媛県 高知県',
  '福岡県 佐賀県 長崎県 熊本県 大分県 宮崎県 鹿児島県',
  '沖縄県'
].map(names=>names.split(' '));

// 代表郵便番号と地名から「離島の可能性」を判定する。全住所の保証ではない。
// 国交省（離島紹介）に掲載された地名のほか、日本郵便で小川島の郵便番号を確認。
function islandDestination(postal,address) {
  return /^(?:04314|09704|09712|1000[1-6]|1001[1-7]|1002[12]|952|685|6840[34]|817|8115|853|8574|8913|894|906|907|9013[1-9])/.test(postal) ||
    postal==='8470306' ||
    /離島|利尻郡|礼文郡|奥尻郡|羽幌町(天売|焼尻)|女川町(出島|江島)|石巻市(田代浜|網地浜|田代島|網地島|長渡浜)|塩[竈釜]市浦戸|酒田市飛島/.test(address) ||
    /東京(都)?(大島町|利島村|新島村|神津島村|三宅|御蔵島村|八丈|青ヶ島村|小笠原村)|佐渡市|粟島浦村|輪島市(海士町|舳倉島)|熱海市初島/.test(address) ||
    /一色町佐久島|南知多町(日間賀島|篠島)|鳥羽市(神島|答志|菅島|坂手)|志摩市(磯部町)?渡鹿野|志摩市志摩町間崎|近江八幡市沖島|南あわじ市沼島|姫路市家島町|隠岐郡/.test(address) ||
    /備前市日生町(大多府|鴻島)|瀬戸内市牛窓町前島|岡山市東区犬島|玉野市石島|倉敷市下津井(松島|六口島)|笠岡市(高島|白石島|北木島町|真鍋島|飛島|六島)|福山市走島町|大崎上島町|尾道市(百島町|細島)|三原市(鷺浦町|佐木島)|呉市(豊浜町斎島|三角島)|大竹市阿多田|広島市南区似島/.test(address) ||
    /岩国市柱島|周防大島町(情島|浮島|前島|笠佐島)|柳井市平郡|田布施町馬島|平生町佐合島|上関町(祝島|八島)|光市牛島|周南市大津島|防府市野島|萩市(見島|大島|相島|櫃島)|下関市(六連島|蓋井島)/.test(address) ||
    /阿南市伊島町|牟岐町出羽島|小豆郡|直島町|高松市(男木町|女木町)|坂出市(櫃石|岩黒|与島)|丸亀市(本島町|牛島|広島町|手島町|小手島町)|多度津町(佐柳|高見)|三豊市詫間町(粟島|志々島)|観音寺市伊吹町/.test(address) ||
    /越智郡上島町|今治市(関前|馬島|来島|小島)|新居浜市大島|松山市(中島|安居島|興居島|野忽那|睦月|怒和島|津和地|二神|釣島|由良町|泊町)|大洲市長浜町青島|八幡浜市大島|宇和島市(戸島|日振島|嘉島|竹ヶ島|竹ケ島)|宿毛市沖の島町/.test(address) ||
    /宗像市(大島|地島)|福岡市西区(小呂島|玄界島|玄海島)|北九州市小倉北区(藍島|馬島)|新宮町相島|糸島市志摩姫島|唐津市(?:呼子町|鎮西町)?(高島|神集島|小川島|加唐島|松島|馬渡島|向島)|対馬市|壱岐市|五島市|南松浦郡|小値賀町/.test(address) ||
    /松浦市(星鹿町青島|鷹島町黒島|福島町飛島)|平戸市(大島村|度島町|高島)|佐世保市(宇久町|高島町|黒島町)|西海市(崎戸町江島|崎戸町平島|大瀬戸町松島)|長崎市(高島町|池島町)|上天草市大矢野町湯島|天草市御所浦町|姫島村|津久見市(保戸島|地無垢島)|佐伯市(大入島|屋形島|深島)|延岡市島浦町|日南市大島|串間市築島/.test(address) ||
    /奄美市|西之表市|鹿児島(県)?(大島郡|熊毛郡|鹿児島郡)|中種子町|南種子町|屋久島町|種子島|薩摩川内市(上甑町|中甑町|下甑町|里町|鹿島町)|長島町獅子島|鹿児島市新島|石垣市|宮古島市|八重山郡|宮古郡|久米島町|座間味村|渡嘉敷村|粟国村|渡名喜村|[南北]大東村|伊江村|伊平屋村|伊是名村|勝連津堅|知念久高/.test(address);
}

const shippingDayMs = 86400000;
const todayInJapan = () => Math.floor((Date.now()+9*3600000)/shippingDayMs);
let displayedShippingDay;

const noDeliveryPreference = /^(?:(?:お届け)?(?:希望)?(?:日付|日時|日|時間帯?)?(?:指定|希望)?(?:なし|無し|無|しない)|未指定|指定不要|[-ー]+)$/;

function requestedDay(text) {
  if (noDeliveryPreference.test(text)) return null;
  const parts = text.replace(/^(\d{4})(\d{2})(\d{2})$/,'$1-$2-$3')
    .match(/^(\d{4})[年\/.-](\d{1,2})[月\/.-](\d{1,2})日?(?:\([日月火水木金土]\))?$/);
  if (!parts) return NaN;
  const [,y,m,d] = parts.map(Number);
  const date = new Date(Date.UTC(y,m-1,d));
  return date.getUTCFullYear()===y && date.getUTCMonth()===m-1 && date.getUTCDate()===d
    ? date.getTime()/shippingDayMs : NaN;
}

// ヤマトの通常宅急便の5時間帯だけを解釈。未知の表記・時間帯は要確認。
function requestedTimeSlot(text) {
  if (noDeliveryPreference.test(text)) return null;
  if (/^(?:午前中|午前)(?:\((?:0?8(?::00|時)?)[~〜～−–ー-]12(?::00|時)?\))?$/.test(text)) return 8;
  const compact = {'0812':8,'1416':14,'1618':16,'1820':18,'1921':19};
  if (Object.prototype.hasOwnProperty.call(compact,text)) return compact[text];
  const range = text.match(/^(0?8|14|16|18|19)(?::00|時(?:00分)?)?[~〜～−–ー-](12|16|18|20|21)(?::00|時(?:00分)?)?$/);
  if (!range) return NaN;
  const start=Number(range[1]),end=Number(range[2]);
  return ({8:12,14:16,16:18,18:20,19:21})[start]===end?start:NaN;
}

// exact > same city > same prefecture > representative area.
// 未照会の郵便番号については地域の参考値。指定時間に間に合わない
// 代表値がある場合は1日早める運用上の目安であり、公式の指定日時保証ではない。
function shippingEstimate(region,postal,storeId,slot) {
  const column = ['3rd','sendai','fukuoka'].indexOf(storeId)+3;
  if (column<3) return null;
  const group = shippingRegions.find(names=>names.some(name=>region.startsWith(name)));
  const pref = group?.find(name=>region.startsWith(name));
  if (!pref) return null;
  const postalRow = shippingEvidence.find(row=>row[2]===postal);
  if (postalRow && postalRow[0]!==pref) return null;
  const area = shippingEvidence.filter(row=>group.includes(row[0]) && row[column]);
  const prefecture = area.filter(row=>row[0]===pref);
  const city = prefecture.filter(row=>region.slice(pref.length).startsWith(row[1]));
  const exact = prefecture.filter(row=>row[2]===postal);
  const pool = exact.length?exact:city.length?city:prefecture.length?prefecture:area;
  if (!pool.length) return null;
  const candidates=pool.map(row=>{
    const [days,first]=row[column];
    const advance=slot!==null && slot<first;
    return {days:days+(advance?1:0),advance,base:days};
  });
  const days=Math.max(...candidates.map(c=>c.days));
  const base=Math.max(...candidates.map(c=>c.base));
  return {days,advance:days>base,exact:exact.length>0,
    sampledPrefecture:prefecture.length>0};
}

function departureDetail(order,storeId,today) {
  if (order.status!=='発送可能') return detail('出荷予定日','発送保留中');
  const link = '<a href="https://date.kuronekoyamato.co.jp/date/Takkyubin" target="_blank" rel="noopener noreferrer">ヤマト運輸の配達日数</a>';
  const display = (label,color='inherit',note='',after='') => '<div class="details"><strong>出荷予定日（目安）</strong> '+
    '<strong style="color:'+color+'">'+escapeHtml(label)+'</strong>'+escapeHtml(note)+'　'+link+after+'</div>';
  const check = (reason='') => display('出荷日要確認'+(reason?'（'+reason+'）':''),'#805000','',
    'を調べ、指定日時に間に合うように発送してください。');
  // 明細に空欄がある場合は同じ受注・店舗内の値を使う。矛盾は確定しない。
  const distinct = (key,parse=v=>v) => [...new Set(order.items.map(item=>String(item[key]??'')
    .normalize('NFKC').replace(/\s/g,'')).filter(Boolean).map(parse))];
  const dates = distinct('desiredDate',requestedDay);
  const addresses = distinct('region');
  const postals = distinct('postal',v=>v.replace(/[-ー]/g,''));
  if (addresses.some(a=>islandDestination('',a)) || postals.some(z=>/^\d{7}$/.test(z) && islandDestination(z,''))) return check('離島の可能性');
  if (!dates.length || (dates.length===1 && dates[0]===null)) return detail('出荷予定日','通常発送');
  if (dates.length!==1 || !Number.isFinite(dates[0]) || addresses.length!==1 || postals.length!==1 ||
      !/^(?!000)\d{7}$/.test(postals[0])) return check();
  const times=distinct('desiredTime',requestedTimeSlot);
  if (times.length>1 || (times.length===1 && times[0]!==null && !Number.isFinite(times[0]))) return check('指定時間帯');
  const slot=times.length?times[0]:null;
  const estimate=shippingEstimate(addresses[0],postals[0],storeId,slot);
  if (!estimate) return check();
  const day=dates[0]-estimate.days;
  const date=new Date(day*shippingDayMs);
  const md=(date.getUTCMonth()+1)+'月'+date.getUTCDate()+'日（'+'日月火水木金土'[date.getUTCDay()]+'）';
  const label=day<today?'出荷期限超過':day===today?'本日出荷':day===today+1?'明日出荷':'';
  // 日付指定のたびにライブ照会するわけではない。常に公式確認へのリンクを残す。
  const notes=[];
  if (!estimate.exact) notes.push(estimate.sampledPrefecture?'代表地点基準':'地域参考');
  if (estimate.advance) notes.push('時間指定のため1日早める目安');
  notes.push('要確認');
  return display(label?label+'　'+md:md+'出荷',day<today?'#b42318':day===today?'#b54c00':'inherit',
    '　（'+notes.join('・')+'）');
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
