const storageKey = 'flamingo-google-oauth-v1';
const random = () => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
function toBase64Url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
}

export async function startGoogleSignIn(client, redirect) {
  const redirectUrl = new URL(redirect);
  if (!/^[a-z0-9.-]+\.apps\.googleusercontent\.com$/.test(client || '') ||
      redirectUrl.origin !== location.origin || redirectUrl.search || redirectUrl.hash) {
    throw Error('Google接続設定を管理担当者に確認してください');
  }
  const state = random();
  const verifier = random();
  const challenge = toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier))));
  sessionStorage.setItem(storageKey,JSON.stringify({state,verifier,client,redirect,expires:Date.now()+10*60*1000}));
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({client_id:client,redirect_uri:redirect,response_type:'code',
    scope:'openid email',state,code_challenge:challenge,code_challenge_method:'S256',prompt:'select_account'});
  location.assign(url.href);
}

export function takeGoogleCallback() {
  const url = new URL(location.href);
  if (!['code','error','state'].some(key => url.searchParams.has(key))) return null;
  const params = new URLSearchParams(url.search);
  for (const key of ['code','error','state','scope','authuser','prompt','error_description','error_uri','hd','iss']) {
    url.searchParams.delete(key);
  }
  history.replaceState(null,'',url);
  let saved;
  try {
    saved = JSON.parse(sessionStorage.getItem(storageKey));
    sessionStorage.removeItem(storageKey);
  } catch {}
  if (!saved || saved.expires <= Date.now() || !saved.state || params.get('state') !== saved.state ||
      params.has('error') || !params.get('code')) {
    return {error:'Google認証を完了できませんでした。「Googleで接続」からやり直してください。'};
  }
  return {credentials:{code:params.get('code'),verifier:saved.verifier,client:saved.client,redirect:saved.redirect}};
}
