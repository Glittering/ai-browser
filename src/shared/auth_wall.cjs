// 登录墙 / 登录态探测。
//
// 为什么需要它（来自一次真实事故，不是假想）：
//   2026-10-17 往 CSDN 发文章，会话早已失效，editor.csdn.net/md/ 被 302 到
//   passport.csdn.net/login?code=applets。此时 ui.get_tree / ui.evaluate / ui.act
//   全部照常返回、毫无异常，操作在这个状态下继续了很久，最后失败被归因到
//   bizapi 的 401 上 —— 而那只是会话失效的下游表现。排查顺序从最基础的
//   "我还登着吗"就已经偏了。
//
// 更糟的是 context.session.logged_in 当时**主动说了谎**。它的 cookie 判定是：
//       document.cookie.indexOf("token") >= 0
//   CSDN 未登录时 cookie 串里照样有 csrfToken —— 子串命中 "token"，于是判定
//   logged_in = true。一个本该报警的字段，变成了掩护。
//
// 所以这里做三件事：
//   1. cookie 判定按**名字**匹配，并显式排除 csrf/xsrf 类（它们恰恰在未登录时也存在）；
//   2. 将认证界面 auth_surface 与工作流阻断 auth_wall 分离；密码框只有结合表单上下文
//      才能升级为登录墙，单独存在时不改变登录态结论；
//   3. logged_in 收紧：去掉"正文超过 1000 字就算登录"这种没有信息量的兜底
//      （CSDN 登录页正文远超 1000 字，而误判方向是"说有登录"——代价最高的方向）。
//
// 诚实边界：这些都是启发式；URL、明确过期文案和带登录意图的凭据表单是墙证据。
// logged_in 的语义是"看着像登录态"，宁紧勿松 —— 误报未登录只会让调用方多验一次，
// 误报已登录会让它带着错误假设走完整条流程。

/** 主机名里的登录/鉴权服务标识。 */
const AUTH_HOST_RE = /(^|\.)(passport|login|signin|sso|auth|accounts|id)\./i;

/**
 * 路径段里的登录墙标识。按**段边界**匹配，不是全文 indexOf ——
 * `/blog/login-tips` 这种讲登录的文章页不该被判成登录墙。
 */
const LOGIN_PATH_RE =
  /(^|\/)(login|log-in|signin|sign-in|passport|sso|oauth|authorize|cas)(\/|$|[?#.])/i;

/**
 * cookie 名表示"已登录"的白名单（按完整名字/段匹配，不是任意子串）。
 *
 * 踩过的坑（都是真实数据，不是假想）：
 *   - `uid` / `userid` **不能**进白名单：CSDN 未登录时的 `p_uid` 是埋点 partner id，
 *     旧口径放它进去会让未登录态被判成已登录 —— 正是要防的那类误判；
 *   - `UserName` / `UserInfo` / `UserToken` 必须进：它们是 CSDN 的真鉴权项，
 *     而 "token" 前后没有分隔符，靠 (^|_)token(_|$) 这种段匹配抓不到。
 */
const AUTH_COOKIE_NAME_RE =
  /(^|_|-)(token|auth|session|sessionid|sid|jwt|login|loggedin|logged_in|access_token|refresh_token|username|userinfo|usertoken|nickname|uname)(_|$|-)/i;

/**
 * cookie 名排除项。csrf/xsrf token 是防跨站用的，未登录时照样存在 ——
 * 把它算进登录证据，正是 CSDN 那次误判的直接原因。
 */
const CSRF_COOKIE_NAME_RE = /csrf|xsrf|_stm|stm_/i;

const LOGIN_INTENT_RE = /\b(?:log[ -]?in|sign[ -]?in|authenticate|reauthenticate)\b|登录|登入|登陆|重新登录|重新认证/i;

/**
 * 这个 cookie 名能不能作为"已登录"的证据。
 * @param {string} name cookie 名（不含值）
 * @returns {boolean}
 */
function isAuthCookieName(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return false;
  if (CSRF_COOKIE_NAME_RE.test(n)) return false;
  if (AUTH_COOKIE_NAME_RE.test(n)) return true;
  // 一些站点用裸名，如 `TOKEN` / `SESSION` / `Auth` / `UserName`。整体匹配才算，
  // 避免 `csrfToken` 这类复合名靠子串蒙混过关。
  return /^(token|auth|session|sessionid|sid|jwt|username|userinfo|usertoken|nickname|uname|login|loggedin)$/.test(n);
}

/**
 * 把 `document.cookie` 串拆成名字列表。只需要名字，不解析值
 * （值可能含 base64 的 '='，按第一个 '=' 切就够了）。
 * @param {string} cookieString
 * @returns {string[]}
 */
function parseCookieNames(cookieString) {
  return String(cookieString || '')
    .split(';')
    .map((kv) => kv.split('=')[0].trim())
    .filter(Boolean);
}

/**
 * Whether a password input is actually rendered in the current viewport.
 * `styles` is ordered from the input itself through its ancestors. Native or
 * script-driven disabled/readonly flags deliberately do not affect visibility.
 */
function isVisibleInViewport(input) {
  if (!input || !input.rect || !input.viewport) return false;
  const r = input.rect;
  const v = input.viewport;
  const left = Number(r.left !== undefined ? r.left : r.x);
  const top = Number(r.top !== undefined ? r.top : r.y);
  const width = Number(r.width);
  const height = Number(r.height);
  const right = Number(r.right !== undefined ? r.right : left + width);
  const bottom = Number(r.bottom !== undefined ? r.bottom : top + height);
  const viewportWidth = Number(v.width);
  const viewportHeight = Number(v.height);
  if (![left, top, right, bottom, width, height, viewportWidth, viewportHeight].every(Number.isFinite)) return false;
  if (!(width > 0 && height > 0 && viewportWidth > 0 && viewportHeight > 0)) return false;
  if (!(right > 0 && bottom > 0 && left < viewportWidth && top < viewportHeight)) return false;

  const styles = Array.isArray(input.styles) ? input.styles : [];
  for (const style of styles) {
    if (!style) continue;
    const display = String(style.display || '').toLowerCase();
    const visibility = String(style.visibility || '').toLowerCase();
    const contentVisibility = String(style.contentVisibility || style.content_visibility || '').toLowerCase();
    const opacity = Number.parseFloat(style.opacity);
    if (style.hidden === true || display === 'none' || visibility === 'hidden' || visibility === 'collapse' || contentVisibility === 'hidden') return false;
    if (Number.isFinite(opacity) && opacity <= 0) return false;
  }
  return true;
}

/**
 * A visible password input creates a credential surface, not automatically an
 * authentication wall. Login classification requires evidence local to the
 * same form: login route/action, login-labelled action control, or an identity
 * field paired with a submit/action control.
 */
function detectAuthSurface(input) {
  const fields = input && Array.isArray(input.passwordFields) ? input.passwordFields.filter(Boolean) : [];
  if (!fields.length) return { present: false, kind: 'none', evidence: [] };

  const evidence = ['visible_password_field'];
  let login = false;
  for (const field of fields) {
    const action = String(field.formAction || '');
    if (action) {
      try {
        const u = new URL(action, 'http://relative.invalid');
        if (AUTH_HOST_RE.test(u.hostname) || LOGIN_PATH_RE.test(u.pathname)) {
          login = true;
          evidence.push('login_form_action');
        }
      } catch (_) {}
    }

    const labels = Array.isArray(field.submitLabels) ? field.submitLabels : [];
    if (labels.some((label) => LOGIN_INTENT_RE.test(String(label || '')))) {
      login = true;
      evidence.push('login_action_label');
    }

    if (field.hasIdentityField === true && field.hasSubmitControl === true) {
      login = true;
      evidence.push('identity_and_submit');
    }
  }

  return { present: true, kind: login ? 'login' : 'unknown', evidence: Array.from(new Set(evidence)) };
}

/**
 * 登录墙探测。命中任一硬事实即 detected：
 *   - URL 的 host 命中登录/鉴权服务域名（passport.csdn.net、sso.example.com…）
 *   - URL 的 path 命中登录墙路径段（/login、/signin、/passport、/oauth/authorize…）
 *   - 页面上存在具备登录上下文的凭据表单（密码框本身不是硬证据）
 *
 * 纯文本"登录"字样**不**作为独立触发条件：大量正常页面都含这两个字。
 * 但明确的"登录已失效 / 会话已过期 / session expired"属于强信号，
 * 用于覆盖服务端已失效、但浏览器仍保留旧鉴权 cookie 的情况。
 *
 * @param {{url?: string, authSurface?: object, bodyText?: string}} input
 * @returns {{detected: boolean, reason: string|null, matched: string|null}}
 */
function detectAuthWall(input) {
  const url = String((input && input.url) || '');
  const authSurface = input && input.authSurface;
  const bodyText = String((input && input.bodyText) || '').slice(0, 20000);

  let host = '';
  let path = '';
  try {
    const u = new URL(url, 'http://relative.invalid');
    host = u.hostname || '';
    path = u.pathname || '';
  } catch (e) {
    // URL 解析失败时退化成字符串匹配，总比静默不判好。
    host = url;
    path = url;
  }

  const hostMatch = host.match(AUTH_HOST_RE);
  if (hostMatch) {
    // 去掉首尾的点：matched 要能直接读（"passport" 而不是 "passport."）。
    return { detected: true, reason: 'auth_host', matched: hostMatch[0].replace(/^\.+|\.+$/g, '') };
  }
  const pathMatch = path.match(LOGIN_PATH_RE);
  if (pathMatch) {
    return { detected: true, reason: 'login_path', matched: pathMatch[0] };
  }
  // A valid-looking auth cookie can outlive the server-side session. Explicit
  // expiry copy is therefore a hard wall signal and must override cookie evidence.
  const expiredMatch = bodyText.match(/(?:登录(?:状态)?(?:已经|已)?(?:失效|过期)|会话(?:已经|已)?(?:失效|过期)|(?:your )?session(?: has)? expired|login session expired)/i);
  if (expiredMatch) {
    return { detected: true, reason: 'session_expired_text', matched: expiredMatch[0].slice(0, 80) };
  }
  if (authSurface && authSurface.present === true && authSurface.kind === 'login') {
    return { detected: true, reason: 'login_surface', matched: null };
  }
  return { detected: false, reason: null, matched: null };
}

/**
 * "看着像登录态吗"——收紧过的启发式。
 *
 * 与旧实现的差别：
 *   - 删掉 `bodyText.length > 1000`（没有信息量，且误判方向是"说有登录"）；
 *   - cookie 按名字判，csrf 类显式排除；
 *   - auth_wall.detected 是硬否决项：已经在登录墙上，不可能同时是登录态。
 *
 * @param {{url?: string, authSurface?: object, bodyText?: string, hasAvatar?: boolean,
 *          cookieString?: string, cookieNames?: string[]}} input
 * @returns {{logged_in: boolean, evidence: string[]}}
 */
function looksLoggedIn(input) {
  const url = String((input && input.url) || '');
  const wall = detectAuthWall({
    url,
    authSurface: input && input.authSurface,
    bodyText: input && input.bodyText,
  });
  const evidence = [];

  if (wall.detected) {
    return { logged_in: false, evidence: ['auth_wall:' + wall.reason] };
  }

  let cookieNames = (input && input.cookieNames) || parseCookieNames(input && input.cookieString);
  const hasAuthCookie = cookieNames.some(isAuthCookieName);
  if (hasAuthCookie) evidence.push('auth_cookie');
  if (input && input.hasAvatar) evidence.push('avatar');

  return { logged_in: hasAuthCookie || !!(input && input.hasAvatar), evidence };
}

module.exports = {
  AUTH_HOST_RE,
  LOGIN_PATH_RE,
  isAuthCookieName,
  parseCookieNames,
  detectAuthWall,
  isVisibleInViewport,
  detectAuthSurface,
  looksLoggedIn,
};
