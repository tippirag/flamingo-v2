const protocol = 'flamingo-direct-production-v1';
const sessionKey = 'flamingo-production-session-v1:'+location.pathname;
const mutations = new Set(['add','edit','remove','removeSelected','changeLocation','deleteLocation','saveCsv','csv','ship']);
const hex = bytes => Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('');
const makeId = () => hex(crypto.getRandomValues(new Uint8Array(24)));
const load = key => { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } };
const store = (key,value) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key,JSON.stringify(value));
  } catch {}
};

export function directTransport(endpoint) {
  let session = load(sessionKey);
  const inFlight = new Set();

  function close() {
    session = null;
    store(sessionKey,null);
  }

  function hasSession() {
    if (session && session.expires > Date.now()) return true;
    close();
    return false;
  }

  async function post(payload) {
    if (!/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(endpoint || '')) {
      throw Error('本番用GASの /exec を設定してください');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(),35000);
    try {
      const reply = await fetch(endpoint,{method:'POST',mode:'cors',credentials:'omit',redirect:'follow',
        cache:'no-store',referrerPolicy:'no-referrer',headers:{'Content-Type':'text/plain;charset=UTF-8'},
        body:JSON.stringify({protocol,...payload}),signal:controller.signal});
      const data = reply.ok && await reply.json();
      if (data?.protocol !== protocol) throw Error('応答形式が異なります');
      return data;
    } catch {
      throw Object.assign(Error('通信結果を取得できません（CORS・リダイレクト・回線を確認）。更新操作は自動再送しません。'),
        {transport:true});
    } finally { clearTimeout(timer); }
  }

  function unwrap(reply) {
    if (reply.ok) return reply.result;
    if (reply.reconnect) close();
    throw Object.assign(Error(reply.error || '処理を確認してください'),{reconnect:!!reply.reconnect});
  }

  return {
    close,hasSession,
    async probe() { return unwrap(await post({command:'probe'})); },
    async connect(credentials) {
      const result = unwrap(await post({command:'signIn',input:credentials}));
      if (typeof result?.session !== 'string' || !Number.isFinite(result.expires)) throw Error('接続を確定できません');
      session = result;
      store(sessionKey,session);
    },
    async request(command,input = {}) {
      if (!hasSession()) throw Object.assign(Error('Google接続の期限が切れました。再接続してください'),{reconnect:true});
      const activeSession = session.session;
      // Keep only the action digest and its receipt ID across an uncertain response.
      const key = mutations.has(command) ? sessionKey+':pending:'+hex(new Uint8Array(await crypto.subtle.digest(
        'SHA-256',new TextEncoder().encode(JSON.stringify([command,input]))))) : '';
      if (key && inFlight.has(key)) throw Error('同じ操作を処理中です');
      const previous = key && load(key);
      const requestId = typeof previous === 'string' && /^[a-f0-9]{48}$/.test(previous) ? previous : makeId();
      if (key) {
        inFlight.add(key);
        store(key,requestId);
      }
      try {
        const reply = await post({command,input,requestId,session:activeSession});
        const result = unwrap(reply);
        if (key) store(key,null);
        return result;
      } finally { if (key) inFlight.delete(key); }
    },
  };
}
