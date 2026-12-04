/**
 * dsh-croli-connect 的浏览器半身：一张克制的管理卡片。
 *
 * 位置：正规 Bundle 配置槽 `plugins.bundle.config`，key 是包名
 * `dsh-croli-connect`，渲染在插件页里该 bundle 的描述与行列表之间
 * （`PluginConfigViewProps`，view: 'page'）。
 *
 * 另外两处出口，供 `dsh-connect-hub` 复用（它按裸包名 `require` 本模块）：
 *   · `CroliPluginPage` —— Hub 里那个 Croli tab 的页面组件；
 *   · `CROLI_ICON_DATA_URI` —— tab 图标，值是同源路由 `/api/croli-connect/icon`。
 *
 * 第三处是输入框里的图标：注册在 `conversation.input.right`，仅在当前会话选中的
 * provider 是 `croli` / `croli-*` 时出现；点开复用同一个信息组件（见 `CroliPanel`）。
 *
 * 边界（故意不做的事）：
 *   · 不自动启用、不自动授权、不自动注册设备、不自动取模型池；挂载与打开弹窗只
 *     GET 本插件的本地缓存（status / models / account），不触达上游；
 *   · 不自动签到、不自动查真实账户：签到与账户刷新都只在用户点击后 POST；
 *   · 余额未知时显示「未查询」，绝不当成 0；
 *   · 不展示账户 sub / email / 任何密钥，不提供密钥输入框；
 *   · 不轮询授权：授权走浏览器 PKCE 本地回调，用户回到卡片点「检查认证状态」才查；
 *   · 不写 localStorage / sessionStorage，授权链接只活在本卡片的内存里，
 *     且不做 window.open（异步弹窗会被浏览器拦截）——由用户点链接自己打开；
 *   · 不自动注销账户：「退出登录」与「重置设备身份」都是显式点击 + 二次确认，
 *     且只删本机文件，不通知服务端；
 *   · 所有会打网络/改状态的按钮都只在用户点击后动作，动作期间全部禁用。
 *
 * 不做 JSX：只用 React.createElement + 宿主主题 token，不 import 任何 Harness
 * Client 包（primitives 之类会被 host 改名，且抛错会整块空白）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-croli-connect',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } = React

    /** 本卡片与 Host 路由共用的前缀；Host 半身必须注册同一组路径。 */
    const API = '/api/croli-connect'
    const STATUS_PATH = API + '/status'
    const MODELS_PATH = API + '/models'
    const SET_MODEL_PATH = API + '/set-model'
    const REFRESH_MODELS_PATH = API + '/refresh-models'
    const ACCOUNT_PATH = API + '/account'
    const REFRESH_ACCOUNT_PATH = API + '/refresh-account'
    const CHECK_IN_PATH = API + '/check-in'
    const INVITES_PATH = API + '/invites'
    const ICON_PATH = API + '/icon'
    const CROLI_PROVIDER = 'croli'

    /** 图标：同源 PNG，可直接当 `img src` 用（Hub tab 与输入框图标共用）。 */
    const CROLI_ICON_DATA_URI = ICON_PATH

    /**
     * 用户动作清单。method 固定 POST（除 status），path 只来自这张表，
     * 卡片不会拼接任意路径。
     */
    const ACTIONS = Object.freeze({
      login: { path: '/login', label: '浏览器授权', hint: '由你在浏览器网页里自行完成授权' },
      logout: { path: '/logout', label: '退出登录', hint: '删除本机保存的登录，回到未登录状态；不会通知服务端，也不会删除已注册的设备' },
      cancelLogin: { path: '/cancel-login', label: '取消授权', hint: '撤回当前这次浏览器授权' },
      checkAuth: { path: '/check-auth', label: '检查认证状态', hint: '在浏览器完成授权（会回调到本机）后点这里确认；检查会复用已有令牌，临近到期时自动续期' },
      registerDevice: { path: '/register-device', label: '注册本插件设备', hint: '显式发起一次设备注册，可能占用账号的一个设备名额；已有设备会直接复用，不发聊天' },
      resetDevice: { path: '/reset-device', label: '重置设备身份', hint: '删除本机的设备密钥，下次注册会生成一把新密钥并重新登记；换账号后旧设备不被接受时用；不访问网络' },
      refreshModels: { path: '/refresh-models', label: '刷新模型', hint: '用当前登录态查询模型池；不注册设备，也不发聊天请求' },
    })

    /** 受控错误码 → 中文提示。未列出的码只显示码本身，不回显响应正文。 */
    const ERROR_TEXT = Object.freeze({
      not_ready: '后台尚未就绪，宿主侧集成还没完成',
      unavailable: '连不上本插件的后台路由',
      invalid_origin: '本机服务地址不可信，已拒绝',
      forbidden: '本机服务拒绝了这次请求（来源不可信或跨源）',
      method_not_allowed: '本机服务不接受这个请求方法',
      not_found: '本机服务没有这个路由',
      missing_credential: '缺少本地控制令牌',
      unauthorized: '控制令牌被拒绝',
      pool_invalid: '服务池返回的数据不可用',
      device_proxy_required: '此模型需要本地设备代理，当前连接尚未完成',
      auth_status_error: '暂时无法确认账号状态，请稍后检查认证；不代表需要重新登录',
      session_check_failed: '检查会话时出错，未改动现有登录状态；可稍后再检查认证',
      login_denied: '你在授权页面上拒绝或取消了授权，请重新发起浏览器授权',
      login_expired: '这次授权已过期，请重新发起浏览器授权',
      oauth_exchange_failed: '授权回调已收到，但换取令牌失败；请重新发起浏览器授权',
      refresh_unconfirmed: '上次续期没有确认结果，未重复续期；请先检查认证状态',
      refresh_locked: '另一个续期正在进行中，请稍后再检查认证',
      device_registration_uncertain: '上次设备注册的结果没有确认，请不要反复点击；先检查认证状态并确认是否已有设备，再刷新模型',
      device_registration_required: '尚未注册本插件的设备：请先点击“注册本插件设备”完成一次显式注册',
      artifact_absent: '本插件的私有登录资料缺失：请先完成浏览器授权并检查认证；若提示缺设备资料，再点“注册本插件设备”',
      session_expired: '登录会话临近到期，请检查认证以便续期',
      superseded: '连接已停用，本次模型刷新结果已作废',
      untrusted_authorization_url: '登录链接不可信，已忽略',
      already_running: '连接已经启用',
      not_running: '连接尚未启用',
      login_in_progress: '已有一次登录在进行中',
      no_pending_login: '当前没有进行中的登录',
      logout_failed: '删除本机登录失败，登录状态未改变；请稍后重试',
      reset_failed: '删除本机设备身份失败，设备文件未改变；请稍后重试',
      busy: '上一个操作还没结束',
      invalid_model: '模型标识无效',
      unknown_model: '模型不在当前目录里，请先刷新模型',
      invalid_task: '签到任务标识无效',
      unknown_checkin_task: '签到任务已经变化，请先刷新账户',
      already_checked_in: '这个签到已经完成过了',
      checkin_unavailable: '当前不可签到',
      checkin_busy: '已有一次签到正在进行',
      identity_required: '需要先登录（本机没有可用的登录态）',
      identity_unavailable: '读不到本机登录态，请稍后重试',
      invalid_response: '账户服务返回的数据不可用',
      transport_error: '连接账户服务失败，请稍后重试',
      runtime_changed: '连接状态已变化，本次结果作废，请重试',
      http_error: '请求失败',
      network_error: '请求没有发出去或连接中断',
      timeout: '请求超时',
    })

    const TOKEN = /^[a-z0-9_-]{1,32}$/u

    const C = {
      bgLayer1: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      bgLayer2: 'var(--dsw-alias-bg-layer-2, #f5f5f5)',
      borderL2: 'var(--dsw-alias-border-l2, #e5e5e5)',
      labelPrimary: 'var(--dsw-alias-label-primary, #171717)',
      labelSecondary: 'var(--dsw-alias-label-secondary, #737373)',
      brand: 'var(--dsw-alias-brand-primary, #2563eb)',
      // 主按钮底色与前景必须成对取自宿主按钮 token：`brand-primary` 在暗色主题下
      // 是近白色，若把它当底色再写死白字就是白底白字。
      buttonFill: 'var(--dsw-alias-button-primary-fill, #0f1115)',
      buttonForeground: 'var(--dsw-alias-label-primary-foreground, #ffffff)',
      error: 'var(--dsw-alias-state-error-primary, #dc2626)',
      success: 'var(--dsw-alias-state-business-primary, #15803d)',
      warn: 'var(--dsw-alias-state-warn-primary, #d97706)',
      radiusSm: 'var(--dsw-radius-sm, 4px)',
      radiusMd: 'var(--dsw-radius-md, 8px)',
    }

    const CARD = {
      background: C.bgLayer1,
      border: '1px solid ' + C.borderL2,
      borderRadius: C.radiusMd,
      padding: 16,
      display: 'flex',
      flexDirection: 'column',
      gap: 12,
      boxSizing: 'border-box',
    }
    const TITLE = { fontSize: 13, fontWeight: 600, color: C.labelPrimary }
    const ROW = { display: 'flex', flexWrap: 'wrap', gap: 16, fontSize: 12, color: C.labelSecondary }
    const NOTE = { fontSize: 12, lineHeight: 1.6, color: C.labelSecondary }
    const ERR = { fontSize: 12, lineHeight: 1.6, color: C.error }
    const OK = { fontSize: 12, lineHeight: 1.6, color: C.success }
    const WARN = { fontSize: 12, lineHeight: 1.6, color: C.warn }
    const SECTION = { display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid ' + C.borderL2, paddingTop: 10 }
    const SECTION_HEAD = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }
    const HEADING = { fontSize: 12, fontWeight: 600, color: C.labelPrimary }
    const META = { fontSize: 11, color: C.labelSecondary }
    const LIST = { display: 'flex', flexDirection: 'column', gap: 6 }
    const LIST_ROW = { display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, flexWrap: 'wrap' }
    const ROW_MAIN = { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, flex: '1 1 120px' }
    const VALUE = { color: C.labelPrimary, fontWeight: 500 }

    /** 模型表：与 Buddy / OfficeAce 同一套呈现（表头 + 对齐列 + 复选框）。 */
    const MODEL_GRID = '44px minmax(110px, 1.3fr) minmax(140px, 1.6fr) 72px 66px 56px'
    const TABLE = { border: '1px solid ' + C.borderL2, borderRadius: C.radiusMd, overflow: 'hidden' }
    const THEAD = {
      display: 'grid',
      gap: 10,
      padding: '6px 10px',
      fontSize: 12,
      fontWeight: 600,
      color: C.labelSecondary,
      background: C.bgLayer2,
      alignItems: 'center',
    }
    /** 一行模型：与表头同列宽，只是常规字重。 */
    const MODEL_ROW = {
      display: 'grid',
      gap: 10,
      padding: '5px 10px',
      fontSize: 12,
      fontWeight: 400,
      color: C.labelPrimary,
      alignItems: 'center',
      borderBottom: '1px solid ' + C.borderL2,
    }
    const MONO = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11 }
    const INPUT = {
      boxSizing: 'border-box',
      padding: '4px 8px',
      fontSize: 12,
      color: C.labelPrimary,
      background: C.bgLayer1,
      border: '1px solid ' + C.borderL2,
      borderRadius: C.radiusSm,
    }

    function buttonStyle(primary, disabled) {
      return {
        padding: '6px 12px',
        fontSize: 12,
        borderRadius: C.radiusSm,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.5 : 1,
        border: '1px solid ' + (primary ? C.buttonFill : C.borderL2),
        background: primary ? C.buttonFill : C.bgLayer1,
        color: primary ? C.buttonForeground : C.labelPrimary,
      }
    }

    /** 把任意错误收成 {code, text}：只保留 boring token，绝不带响应正文。 */
    function toError(value) {
      const raw = typeof value === 'string' ? value : ''
      const code = TOKEN.test(raw) ? raw : 'http_error'
      return { code, text: ERROR_TEXT[code] || '操作失败（' + code + '）' }
    }

    /** 从响应里只取受控错误码。 */
    function codeOf(record) {
      const raw = typeof record.error === 'string' ? record.error : ''
      return TOKEN.test(raw) ? raw : 'http_error'
    }

    /**
     * 浏览器授权链接只接受授权方自己的 HTTPS 页面：主机名固定
     * `clerk.croli.net`，无显式端口、无凭据、无片段。query 允许：PKCE 授权
     * 链接自带 `client_id` / `state` / `redirect_uri` 等参数，由用户自己打开。
     */
    function safeAuthorizationUrl(value) {
      if (typeof value !== 'string' || value === '') return null
      let parsed
      try {
        parsed = new URL(value)
      } catch {
        return null
      }
      if (parsed.protocol !== 'https:' || parsed.hostname !== 'clerk.croli.net') return null
      if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '') return null
      if (parsed.hash !== '') return null
      return value
    }

    /** 读 JSON，但绝不让响应正文进入 UI。 */
    async function readJson(response) {
      let body
      try {
        body = await response.json()
      } catch {
        body = undefined
      }
      const record = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {}
      return { ok: response.ok, status: response.status, record }
    }

    /** GET 一个只读路由；返回 {ok, record}，绝不抛。 */
    async function getJson(path) {
      const response = await fetch(path, { method: 'GET', headers: { accept: 'application/json' } })
      return readJson(response)
    }

    /** POST 一个动作路由；body 只在给了对象时发送。 */
    async function postJson(path, body) {
      const init = { method: 'POST', headers: { accept: 'application/json' } }
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      const response = await fetch(path, init)
      return readJson(response)
    }

    function normalizeModels(record) {
      const models = Array.isArray(record.models)
        ? record.models.filter(model => model !== null && typeof model === 'object' && typeof model.id === 'string')
          .map(model => ({
            id: model.id,
            name: typeof model.name === 'string' ? model.name : model.id,
            provider: typeof model.provider === 'string' ? model.provider : CROLI_PROVIDER,
            enabled: model.enabled === true,
            contextWindow: Number.isFinite(model.contextWindow) ? model.contextWindow : null,
            maxTokens: Number.isFinite(model.maxTokens) ? model.maxTokens : null,
            reasoning: model.reasoning === true,
            localBudgets: model.localBudgets === true,
          }))
        : []
      return {
        models,
        enabledCount: Number.isFinite(record.enabledCount) ? record.enabledCount : models.filter(model => model.enabled).length,
        totalCount: Number.isFinite(record.totalCount) ? record.totalCount : models.length,
      }
    }

    function normalizeAccount(record) {
      // Task ids arrive as numbers from the live service (and as strings from some
      // fixtures); both are valid and are kept in their original type, exactly as
      // the Host passes them back to `POST /check-in`. Filtering on `string` here
      // silently emptied the list and hid the check-in button.
      const usableId = value => (Number.isSafeInteger(value) && value >= 0)
        || (typeof value === 'string' && value.length > 0 && value.length <= 128)
      const tasks = Array.isArray(record.checkinTasks)
        ? record.checkinTasks.filter(task => task !== null && typeof task === 'object' && usableId(task.id))
          .map(task => ({
            id: task.id,
            progress: Number.isFinite(task.progress) ? task.progress : 0,
            target: Number.isFinite(task.target) ? task.target : null,
            checkedIn: task.checkedIn === true,
            available: task.available === true,
          }))
        : []
      const trial = record.trial !== null && typeof record.trial === 'object'
        ? {
          active: record.trial.active === true,
          remainingCredits: Number.isFinite(record.trial.remainingCredits) ? record.trial.remainingCredits : null,
          nextResetAt: typeof record.trial.nextResetAt === 'string' ? record.trial.nextResetAt : null,
        }
        : null
      // Behaviour programs that replaced the retired `checkin` event
      // (`daily-first-chat`, `import-sessions`). Display only: nothing on this
      // card reports or claims them, so they are shown as progress + reward.
      //
      // A row without a usable progress/target pair is dropped rather than shown
      // as `0/—`: the Host already drops those, and a row that reached here with a
      // non-numeric progress would render a nonsense fraction.
      const programs = Array.isArray(record.tasks)
        ? record.tasks.filter(task => task !== null && typeof task === 'object' && usableId(task.id)
          && Number.isFinite(task.progress) && Number.isFinite(task.target) && task.target > 0)
          .map(task => ({
            id: task.id,
            name: typeof task.name === 'string' ? task.name : '',
            eventKey: typeof task.eventKey === 'string' ? task.eventKey : '',
            progress: task.progress,
            target: task.target,
            settled: task.settled === true,
            rewardCredits: Number.isFinite(task.rewardCredits) ? task.rewardCredits : 0,
            periodUnit: typeof task.periodUnit === 'string' ? task.periodUnit : '',
          }))
        : []
      return {
        balance: Number.isFinite(record.balance) ? record.balance : null,
        trial,
        checkinTasks: tasks,
        tasks: programs,
        claimableCount: Number.isFinite(record.claimableCount) ? record.claimableCount : null,
        updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
        error: typeof record.error === 'string' ? record.error : null,
        checkinError: typeof record.checkinError === 'string' ? record.checkinError : null,
        taskError: typeof record.taskError === 'string' ? record.taskError : null,
      }
    }

    /**
     * A token budget, abbreviated because those numbers are large and approximate.
     *
     * Only for capacity figures (context/output windows). Balances and credits use
     * `formatCredits`: rounding those loses information the user is checking.
     */
    function compactNumber(value) {
      if (!Number.isFinite(value)) return '—'
      if (value >= 1000000) return Math.round(value / 1000000) + 'M'
      if (value >= 1000) return Math.round(value / 1000) + 'K'
      return String(value)
    }

    /**
     * An exact credit amount: grouped digits, no rounding, no unit suffix.
     *
     * A balance is a number the user reconciles against the service, so `10000`
     * must read as `10,000` rather than the lossy `10K`.
     */
    function formatCredits(value) {
      if (!Number.isFinite(value)) return '—'
      // Keep genuine fractions (a service may report decimals) but drop trailing
      // zeros so a whole number never renders as `10,000.00`.
      const rounded = Math.round(value * 100) / 100
      return Number.isInteger(rounded)
        ? rounded.toLocaleString('zh-CN', { maximumFractionDigits: 0 })
        : rounded.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })
    }

    function formatDate(value) {
      if (typeof value !== 'string') return '—'
      const parsed = Date.parse(value)
      return Number.isNaN(parsed) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(parsed))
    }

    /**
     * 状态展示只有两项：认证 / 模型数量。
     *
     * 纯 JS 版本没有可启停的东西：登录、刷新模型都会直接建立连接，模型目录是否
     * 可用由「模型数量」与模型块共同说明，所以这里不再有「启用/停用连接」这一项。
     * 字段来自 Host 的 status 契约；缺失或类型不对就是未知，不猜成成功。
     *
     * 三项都是 false 时是「未登录」而不是「未知」：Host 只有在确认没有可用会话时
     * 才会这样回答（首次运行、或刚退出登录），说成未知会让人以为状态没读到。
     */
    function describe(status) {
      if (status === null) return { auth: '未知', models: '—' }
      let auth = '未知'
      if (status.authenticated === true) auth = '已登录'
      else if (status.pending === true) auth = '授权进行中'
      else if (status.configured === true) auth = '已配置，账号状态待确认'
      // All three explicitly false is the Host saying "no usable session" — that is
      // 未登录 (a first run, or just after 退出登录), not an unreadable status.
      // Anything else unrecognised stays 未知; it is never guessed as either.
      else if (status.configured === false && status.pending === false) auth = '未登录'
      const count = Number.isFinite(status.modelCount) && status.modelCount >= 0 ? String(status.modelCount) : '—'
      return { auth, models: count }
    }

    function Detail({ label, value }) {
      return h(
        'span',
        null,
        h('span', { style: { color: C.labelSecondary } }, label + '：'),
        h('span', { style: VALUE }, value),
      )
    }

    /** 认证 / 模型数量两行；卡片与弹窗共用。 */
    function StatusRows({ status, loading }) {
      const view = describe(status)
      return h(
        'div',
        { style: ROW },
        h(Detail, { label: '认证', value: loading ? '读取中…' : view.auth }),
        h(Detail, { label: '模型数量', value: loading ? '读取中…' : view.models }),
      )
    }

    /**
     * 积分与签到。
     *
     * 只渲染 Host 侧缓存：余额未知显示「未查询」，绝不当 0；
     * 签到按钮只在 `available === true && checkedIn !== true` 时可点，
     * 点击才发 POST（由 `onCheckIn` 负责）。
     */
    function AccountBlock({ account, loading, busy, error, onRefresh, onCheckIn }) {
      const anyBusy = busy !== null
      const balance = loading && account === null
        ? '读取中…'
        : account === null || account.balance === null ? '未查询' : formatCredits(account.balance)
      const trial = account === null ? null : account.trial
      const tasks = account === null ? [] : account.checkinTasks
      // 行为型任务（`daily-first-chat` 等）取代了旧的 `checkin` 事件，
      // 只展示进度与奖励；上报与领取由 Host 在对话完成后自动完成。
      const programs = account === null ? [] : account.tasks
      // 余额与签到是两次独立查询：各报各的失败，一个坏了不牵连另一个。
      const stale = account !== null && account.error !== null ? toError(account.error) : null
      const staleTasks = account !== null && account.checkinError !== null ? toError(account.checkinError) : null
      const stalePrograms = account !== null && account.taskError !== null ? toError(account.taskError) : null

      return h(
        'div',
        { style: SECTION },
        h(
          'div',
          { style: SECTION_HEAD },
          h('span', { style: HEADING }, '积分与签到'),
          h(
            'button',
            {
              type: 'button',
              style: { ...buttonStyle(false, anyBusy), padding: '2px 8px', fontSize: 11 },
              disabled: anyBusy,
              onClick: () => void onRefresh(),
              title: '显式向账户服务查询一次真实余额与签到状态；打开本面板本身不会查询',
            },
            busy === 'refresh' ? '查询中…' : '刷新账户',
          ),
        ),
        h(
          'div',
          { style: ROW },
          h(Detail, { label: '余额', value: balance }),
          trial !== null && trial.active
            ? h(Detail, { label: '体验额度', value: trial.remainingCredits === null ? '未知' : formatCredits(trial.remainingCredits) })
            : null,
          trial !== null && trial.active && trial.nextResetAt !== null
            ? h(Detail, { label: '下次重置', value: formatDate(trial.nextResetAt) })
            : null,
          account !== null && account.updatedAt !== null
            ? h('span', { style: META }, '更新于 ' + formatDate(account.updatedAt) + '（上次查询的结果，非实时）')
            : null,
        ),
        tasks.length === 0
          ? h(
              'div',
              { style: META },
              staleTasks !== null
                ? '签到任务读取失败：' + staleTasks.text + '（余额不受影响）'
                : programs.length > 0
                  // 旧的每日签到已被换成行为任务，这时说「暂无签到任务」会像是坏了。
                  ? '每日签到已由下方任务取代（完成即自动到账，无需点击）'
                  : '暂无签到任务（点「刷新账户」查询）',
            )
          : h(
              'div',
              { style: LIST },
              tasks.map(task => {
                // 进度是次数（如 1/1），不是容量：不缩写。
                const progress = task.target === null ? '' : ' 进度 ' + formatCredits(task.progress) + '/' + formatCredits(task.target)
                const canCheckIn = task.available === true && task.checkedIn !== true
                return h(
                  'div',
                  // 数字 id `1` 与字符串 id `"1"` 必须是两行：key 带上类型前缀。
                  { key: typeof task.id + ':' + task.id, style: LIST_ROW },
                  h(
                    'span',
                    { style: ROW_MAIN },
                    h('span', { style: VALUE }, task.checkedIn ? '已签到' : '签到任务'),
                    h('span', { style: META, title: String(task.id) }, progress === '' ? String(task.id) : progress.trim()),
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      style: { ...buttonStyle(canCheckIn, !canCheckIn || anyBusy), padding: '2px 8px', fontSize: 11 },
                      disabled: !canCheckIn || anyBusy,
                      onClick: () => void onCheckIn(task),
                      title: canCheckIn ? '显式执行一次签到（会真实请求账户服务）' : '当前不可签到',
                    },
                    busy === task.id ? '签到中…' : task.checkedIn ? '已签到' : canCheckIn ? '签到' : '不可签到',
                  ),
                )
              }),
            ),
        // 行为任务：只读展示。没有按钮——完成行为后由 Host 自动上报并领取。
        programs.length === 0
          ? (stalePrograms === null ? null : h('div', { style: META }, '任务列表读取失败：' + stalePrograms.text + '（不影响余额与模型）'))
          : h(
              'div',
              { style: LIST },
              programs.map(task => {
                const target = task.target === null ? null : task.target
                const progress = target === null
                  ? ''
                  : ' 进度 ' + formatCredits(task.progress) + '/' + formatCredits(target)
                const done = task.settled === true || (target !== null && task.progress >= target)
                const reward = task.rewardCredits > 0 ? ' +' + formatCredits(task.rewardCredits) + ' 积分' : ''
                return h(
                  'div',
                  { key: typeof task.id + ':' + task.id, style: LIST_ROW },
                  h(
                    'span',
                    { style: ROW_MAIN },
                    h('span', { style: VALUE }, task.name === '' ? task.eventKey : task.name),
                    h(
                      'span',
                      { style: META, title: task.eventKey },
                      (task.periodUnit === 'daily' ? '每日' : '一次性') + progress + reward
                        + (done ? ' · 已完成' : ''),
                    ),
                  ),
                )
              }),
            ),
        stale === null ? null : h('div', { style: WARN }, '上次余额查询没成功：' + stale.text + '（余额未更新，签到信息不受影响）'),
        error === null ? null : h('div', { style: ERR }, error.text),
      )
    }

    /**
     * 邀请数据只做类型收敛：状态码原样保留，因为它是「为什么没到账」的答案。
     * 无法识别的行直接丢弃，一条坏记录不该让整张表消失。
     */
    function normalizeInvites(record) {
      const source = record !== null && typeof record === 'object' ? record : {}
      const items = Array.isArray(source.items)
        ? source.items
          .filter(item => item !== null && typeof item === 'object'
            && Number.isSafeInteger(item.id) && item.id >= 0)
          .map(item => ({
            id: item.id,
            status: typeof item.status === 'string' ? item.status : '',
            rewardCredits: Number.isFinite(item.rewardCredits) ? item.rewardCredits : null,
            withheld: item.withheld === true,
            createdAt: typeof item.createdAt === 'string' ? item.createdAt : null,
            completedAt: typeof item.completedAt === 'string' ? item.completedAt : null,
            invitee: typeof item.invitee === 'string' ? item.invitee : '',
          }))
        : []
      return {
        code: typeof source.code === 'string' ? source.code : '',
        url: typeof source.url === 'string' ? source.url : '',
        inviterRewardCredits: Number.isFinite(source.inviterRewardCredits) ? source.inviterRewardCredits : null,
        inviteeRewardCredits: Number.isFinite(source.inviteeRewardCredits) ? source.inviteeRewardCredits : null,
        completedCount: Number.isFinite(source.completedCount) ? source.completedCount : null,
        totalRewardCredits: Number.isFinite(source.totalRewardCredits) ? source.totalRewardCredits : null,
        items,
        hasMore: source.hasMore === true,
        codeError: typeof source.codeError === 'string' ? source.codeError : null,
        listError: typeof source.listError === 'string' ? source.listError : null,
      }
    }

    /**
     * 邀请弹窗。
     *
     * 只读：打开时查一次（`rotate:false` 的官方读取形态），关闭不作任何调用。
     * 用带遮罩的居中模态，因为这里要放一张多行表格；输入框旁的小气泡放不下，
     * 而且卡片本身不增加常驻内容（用户明确要求不要再往面板堆信息）。
     *
     * 状态是服务端自己的枚举（`pending` / `completed`），原样显示：它正是
     * 「为什么没到账」的答案，翻译成更好听的词会把这一点藏起来。
     */
    function InvitesDialog({ open, data, loading, error, onClose, onRetry }) {
      const overlay = {
        position: 'fixed',
        inset: 0,
        zIndex: 2147483000,
        background: 'rgba(0, 0, 0, 0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
      }
      const panel = {
        background: C.bgLayer1,
        border: '1px solid ' + C.borderL2,
        borderRadius: C.radiusMd,
        padding: 16,
        width: '100%',
        maxWidth: 640,
        maxHeight: '80vh',
        overflow: 'auto',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      }
      const cell = { padding: '4px 8px', fontSize: 12, textAlign: 'left', borderBottom: '1px solid ' + C.borderL2 }
      const head = { ...cell, color: C.labelSecondary, fontWeight: 600, borderBottom: '1px solid ' + C.borderL2 }

      // 关闭：Esc 与点遮罩。只在打开时挂监听，避免常驻。
      useEffect(() => {
        if (!open) return undefined
        // `globalThis.document` 而不是裸 `document`：这个 bundle 也会在没有 DOM
        // 的环境里被求值，裸引用会在模块初始化时就抛错。
        const doc = globalThis.document
        if (!doc) return undefined
        const onKey = event => { if (event.key === 'Escape') onClose() }
        doc.addEventListener('keydown', onKey)
        return () => doc.removeEventListener('keydown', onKey)
      }, [open, onClose])

      if (!open) return null

      const items = data === null ? [] : data.items
      const code = data === null ? '' : data.code
      const completed = data === null ? null : data.completedCount
      const total = data === null ? null : data.totalRewardCredits
      // 空码有两种原因，不能都说成失败：真的读失败了（`codeError`），还是这次
      // 恰好没有码（第一次打开、服务端还没生成）。只有前者才是错误。
      const codeFailed = data !== null && data.codeError !== null

      const body = loading
        ? h('div', { style: META }, '读取中…')
        : error !== null
          // 整体失败才落到这里；单边失败由下面的字段各自说明。
          ? h('div', { style: ERR }, error.text)
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
              h(
                'div',
                { style: ROW },
                h(Detail, { label: '邀请码', value: code !== '' ? code : codeFailed ? '读取失败' : '暂无' }),
                completed === null ? null : h(Detail, { label: '已到账人数', value: formatCredits(completed) }),
                total === null ? null : h(Detail, { label: '累计奖励', value: formatCredits(total) }),
              ),
              data !== null && data.inviterRewardCredits !== null
                ? h('div', { style: META }, '每成功邀请 1 人可得 ' + formatCredits(data.inviterRewardCredits) + ' 积分')
                : null,
              code === '' ? null : h(
                'div',
                { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                h('input', {
                  type: 'text',
                  readOnly: true,
                  value: data.url,
                  onFocus: event => event.target.select(),
                  style: { flex: 1, fontSize: 12, padding: '4px 8px', border: '1px solid ' + C.borderL2, borderRadius: C.radiusSm, background: C.bgLayer2, color: C.labelPrimary },
                }),
              ),
              items.length === 0
                ? h('div', { style: META }, '还没有邀请记录')
                : h(
                    'table',
                    { style: { borderCollapse: 'collapse', width: '100%' } },
                    h('thead', null, h('tr', null,
                      h('th', { style: head }, '被邀请人'),
                      h('th', { style: head }, '状态'),
                      h('th', { style: head }, '奖励'),
                      h('th', { style: head }, '时间'),
                    )),
                    h('tbody', null, items.map(item => h(
                      'tr',
                      { key: String(item.id) },
                      h('td', { style: cell }, item.invitee === '' ? '（未显示）' : item.invitee),
                      // 原始状态 + 一句人话：`pending` 就是「对方还没走完结算条件」。
                      h('td', { style: { ...cell, color: item.status === 'completed' ? C.success : C.labelSecondary } },
                        item.status === 'completed' ? '已到账' : item.status === 'pending' ? '待完成' : item.status),
                      h('td', { style: cell }, item.rewardCredits === null ? '—' : formatCredits(item.rewardCredits)),
                      h('td', { style: { ...cell, color: C.labelSecondary } },
                        formatDate(item.completedAt ?? item.createdAt)),
                    ))),
                  ),
              // 只说确定的事：待完成就是还没结算，不是被扣下。
              data !== null && items.some(item => item.withheld === true)
                ? h('div', { style: WARN }, '有邀请被标记为不发放奖励：' + items.filter(i => i.withheld).length + ' 条')
                : null,
              items.some(item => item.status === 'pending')
                ? h('div', { style: META }, '「待完成」表示对方还没满足结算条件（通常是尚未通过邀请链接完成新注册），不是奖励被扣下。')
                : null,
              // 邀请码单独失败时上面已经显示「读取失败」，这里不再重复一句
              // 「显示的是上一次的值」——这个组件不缓存上次的值，那样说并不成立。
              data !== null && data.listError !== null
                ? h('div', { style: WARN }, '邀请记录这次没读到：' + toError(data.listError).text)
                : null,
            )

      return h(
        'div',
        { style: overlay, onClick: event => { if (event.target === event.currentTarget) onClose() } },
        h(
          'div',
          { style: panel, role: 'dialog', 'aria-modal': 'true', 'aria-label': '邀请' },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
            h('span', { style: HEADING }, '邀请'),
            h(
              'div',
              { style: { display: 'flex', gap: 8 } },
              h('button', { type: 'button', style: { ...buttonStyle(false, false), padding: '2px 8px', fontSize: 11 }, onClick: () => onRetry(), disabled: loading }, loading ? '刷新中…' : '刷新'),
              h('button', { type: 'button', style: { ...buttonStyle(false, false), padding: '2px 8px', fontSize: 11 }, onClick: () => onClose() }, '关闭'),
            ),
          ),
          body,
        ),
      )
    }

    /**
     * 模型列表与开关。只在插件页与 Hub 的 Croli 标签页出现。
     *
     * 与 Buddy / OfficeAce 的模型表同一种呈现：表头 + 对齐列 + 复选框，
     * 计数放在工具行右侧，开关即保存（不需要再点一次「保存」）。
     *
     * `contextWindow` / `maxTokens` 是本地保守预算，不是上游规格——列头写成
     * 「上下文（本地预算）」并在说明里点明，避免被当成服务端事实。
     */
    function ModelsBlock({ models, loading, busy, error, onRefresh, onToggle }) {
      const anyBusy = busy !== null
      const rows = models === null ? [] : models.models
      const [needle, setNeedle] = useState('')
      const visible = needle === ''
        ? rows
        : rows.filter(model => model.id.toLowerCase().includes(needle.toLowerCase())
          || model.name.toLowerCase().includes(needle.toLowerCase()))
      const header = ['启用', '模型', 'id', '上下文', '输出', '推理']
      const cellStyle = { color: C.labelSecondary }
      return h(
        'div',
        { style: SECTION },
        h(
          'div',
          { style: SECTION_HEAD },
          h('span', { style: HEADING }, '模型'),
          h(
            'span',
            { style: META },
            models === null
              ? '读取中…'
              : models.enabledCount + ' / ' + models.totalCount + ' 启用',
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('input', {
            value: needle,
            onChange: event => setNeedle(event.target.value),
            placeholder: '筛选模型',
            spellCheck: false,
            'aria-label': '筛选模型',
            style: { ...INPUT, flex: '0 1 200px' },
          }),
          h(
            'button',
            {
              type: 'button',
              style: { ...buttonStyle(false, anyBusy || loading), padding: '4px 10px', fontSize: 11 },
              disabled: anyBusy || loading,
              onClick: () => void onRefresh(),
              title: ACTIONS.refreshModels.hint,
            },
            busy === 'refreshModels' ? '刷新中…' : '刷新模型',
          ),
        ),
        rows.length === 0
          ? h('div', { style: META }, loading ? '正在读取模型目录…' : '暂无模型：先完成浏览器授权，再点上方「刷新模型」')
          : visible.length === 0
            ? h('div', { style: META }, '没有匹配「' + needle + '」的模型')
            : h(
                'div',
                { style: TABLE },
                h(
                  'div',
                  { style: { ...THEAD, gridTemplateColumns: MODEL_GRID } },
                  header.map((label, index) => h(
                    'span',
                    {
                      key: label,
                      style: index === 0 ? { textAlign: 'center' } : undefined,
                      title: label === '上下文' || label === '输出' ? '本地保守预算，不是上游规格' : undefined,
                    },
                    label,
                  )),
                ),
                visible.map(model => h(
                  'div',
                  {
                    // 多个服务池可以给同名模型：key 用 provider+id，避免 React 复用错行。
                    key: model.provider + ':' + model.id,
                    style: {
                      ...MODEL_ROW,
                      gridTemplateColumns: MODEL_GRID,
                      opacity: model.enabled ? 1 : 0.55,
                    },
                  },
                  h('span', { style: { display: 'flex', justifyContent: 'center' } },
                    h('input', {
                      type: 'checkbox',
                      checked: model.enabled,
                      disabled: anyBusy,
                      onChange: () => void onToggle(model),
                      'aria-label': (model.enabled ? '停用 ' : '启用 ') + model.name,
                      title: model.enabled
                        ? '停用后该模型不再出现在模型选择里（选择持久保存）'
                        : '启用后该模型会出现在模型选择里（选择持久保存）',
                      style: { width: 15, height: 15, accentColor: C.brand, margin: 0, cursor: anyBusy ? 'wait' : 'pointer' },
                    })),
                  h('span', {
                    title: model.id,
                    style: { textDecoration: model.enabled ? 'none' : 'line-through', minWidth: 0.0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  }, model.name),
                  h('code', { style: { ...MONO, ...cellStyle, overflow: 'hidden', textOverflow: 'ellipsis' }, title: model.id }, model.id),
                  h('span', { style: cellStyle },
                    model.localBudgets ? compactNumber(model.contextWindow) : '—'),
                  h('span', { style: cellStyle },
                    model.localBudgets ? compactNumber(model.maxTokens) : '—'),
                  h('span', { style: { color: model.reasoning ? C.success : C.labelSecondary } },
                    model.reasoning ? '支持' : '—'),
                )),
              ),
        rows.length === 0 ? null : h(
          'div',
          { style: META },
          '上下文与输出是本插件的本地保守预算（默认 1M / 128K），可在插件配置里调整，不是服务商公布的上游规格。'
            + '取消勾选只是隐藏该模型，不改变远端权限。',
        ),
        busy !== null && busy !== 'refreshModels' ? h('div', { style: META }, '正在保存选择…') : null,
        error === null ? null : h('div', { style: ERR }, error.text),
      )
    }

    /**
     * 一个自足的信息面板：状态、积分/签到、模型列表。
     *
     * 挂载时只做三件事：GET status / models / account（全是 Host 侧缓存），
     * 不注册设备、不刷新模型池、不查询真实账户。所有写入动作都留给点击。
     *
     * `compact` 为真时（输入框弹窗）省掉连接按钮与长说明，只留信息与账户动作。
     */
    function CroliPanel({ compact }) {
      const [status, setStatus] = useState(null)
      const [loading, setLoading] = useState(true)
      const [models, setModels] = useState(null)
      const [modelsLoading, setModelsLoading] = useState(true)
      const [modelsError, setModelsError] = useState(null)
      const [modelBusy, setModelBusy] = useState(null)
      const [account, setAccount] = useState(null)
      const [accountLoading, setAccountLoading] = useState(true)
      const [accountError, setAccountError] = useState(null)
      const [accountBusy, setAccountBusy] = useState(null)
      const [busy, setBusy] = useState(null)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const [authorizationUrl, setAuthorizationUrl] = useState(null)
      /** 当前等待二次确认的破坏性动作（`logout` / `resetDevice`），或 null。 */
      const [confirming, setConfirming] = useState(null)
      // 邀请弹窗：打开才查，关闭即丢弃结果，卡片不保留任何邀请信息。
      const [invitesOpen, setInvitesOpen] = useState(false)
      const [invites, setInvites] = useState(null)
      const [loadingInvites, setLoadingInvites] = useState(false)
      const [invitesError, setInvitesError] = useState(null)
      const alive = useRef(true)

      /** 清掉本次授权链接；不触碰任何已登录状态。 */
      const clearAuthorization = useCallback(() => {
        setAuthorizationUrl(null)
      }, [])

      const loadStatus = useCallback(async () => {
        try {
          const { ok, record } = await getJson(STATUS_PATH)
          if (!alive.current) return null
          if (!ok) {
            setStatus(null)
            setError(toError(codeOf(record)))
            return null
          }
          setStatus(record)
          setError(record.error === undefined || record.error === null ? null : toError(String(record.error)))
          return record
        } catch {
          if (!alive.current) return null
          setStatus(null)
          setError(toError('network_error'))
          return null
        } finally {
          if (alive.current) setLoading(false)
        }
      }, [])

      const loadModels = useCallback(async () => {
        setModelsLoading(true)
        try {
          const { ok, record } = await getJson(MODELS_PATH)
          if (!alive.current) return null
          if (!ok) {
            setModelsError(toError(codeOf(record)))
            return null
          }
          const next = normalizeModels(record)
          setModels(next)
          setModelsError(null)
          return next
        } catch {
          if (!alive.current) return null
          setModelsError(toError('network_error'))
          return null
        } finally {
          if (alive.current) setModelsLoading(false)
        }
      }, [])

      const loadAccount = useCallback(async () => {
        setAccountLoading(true)
        try {
          const { ok, record } = await getJson(ACCOUNT_PATH)
          if (!alive.current) return null
          if (!ok) {
            setAccountError(toError(codeOf(record)))
            return null
          }
          const next = normalizeAccount(record)
          setAccount(next)
          setAccountError(null)
          return next
        } catch {
          if (!alive.current) return null
          setAccountError(toError('network_error'))
          return null
        } finally {
          if (alive.current) setAccountLoading(false)
        }
      }, [])

      // 挂载只读本地缓存；不做任何会自动触达上游/改状态的调用。
      useEffect(() => {
        alive.current = true
        void loadStatus()
        void loadModels()
        void loadAccount()
        return () => {
          alive.current = false
        }
      }, [loadStatus, loadModels, loadAccount])

      /**
       * Host 启动时会自动恢复已保存的登录并重建模型池，那时本面板可能已经挂载。
       * 只读轮询几次缓存：恢复完成后模型自动出现，用户不必手动刷新页面。
       * 依赖用布尔量而不是 `models` 对象本身——否则每次读取都会换掉对象身份、
       * 重置计数，变成无限轮询。一旦有模型就停。
       */
      const noModels = models === null || models.totalCount === 0
      useEffect(() => {
        if (!noModels) return
        let attempts = 0
        const timer = setInterval(() => {
          attempts += 1
          void loadStatus()
          void loadModels()
          if (attempts >= 6) clearInterval(timer)
        }, 2_000)
        return () => clearInterval(timer)
      }, [noModels, loadStatus, loadModels])

      /** 显式刷新账户：POST 后会真实查询远端；部分成功时按字段各自展示。 */
      const refreshAccount = useCallback(async () => {
        setAccountBusy('refresh')
        setAccountError(null)
        try {
          const { ok, record } = await postJson(REFRESH_ACCOUNT_PATH)
          if (!alive.current) return
          if (ok && record.ok === true && record.account !== null && typeof record.account === 'object') {
            setAccount(normalizeAccount(record.account))
            setAccountError(null)
            return
          }
          setAccountError(toError(codeOf(record)))
          // 余额与签到都失败时 Host 仍会写回上次的部分结果，再读一次缓存即可；
          // 这里刻意不调 loadAccount()，否则它成功后会把自己刚设的错误清掉。
          const cached = await getJson(ACCOUNT_PATH).catch(() => null)
          if (cached !== null && cached.ok && alive.current) setAccount(normalizeAccount(cached.record))
        } catch {
          if (alive.current) setAccountError(toError('network_error'))
        } finally {
          if (alive.current) setAccountBusy(null)
        }
      }, [])

      /** 显式签到：只有用户点了 `available && !checkedIn` 的那个任务才会走到这里。 */
      const checkIn = useCallback(async task => {
        if (accountBusy !== null || task.available !== true || task.checkedIn === true) return
        setAccountBusy(task.id)
        setAccountError(null)
        try {
          const { ok, record } = await postJson(CHECK_IN_PATH, { taskId: task.id })
          if (!alive.current) return
          if (!ok || record.ok !== true) {
            setAccountError(toError(codeOf(record)))
            return
          }
          const awarded = Number.isFinite(record.creditsAwarded) ? record.creditsAwarded : 0
          setNotice('签到成功' + (awarded > 0 ? '，获得 ' + formatCredits(awarded) + ' 积分' : ''))
          if (record.account !== null && typeof record.account === 'object') {
            const next = normalizeAccount(record.account)
            setAccount(next)
            // 签到已成功；这里的 error 只代表随后那次账户刷新失败，不能报成签到失败。
            setAccountError(null)
            if (next.error !== null) setAccountError(toError(next.error))
          }
        } catch {
          if (alive.current) setAccountError(toError('network_error'))
        } finally {
          if (alive.current) setAccountBusy(null)
        }
      }, [accountBusy])

      /** 一个模型的开关；成功后按 Host 返回的快照重画，并顺手刷新状态里的模型数。 */
      const toggleModel = useCallback(async model => {
        if (modelBusy !== null) return
        setModelBusy(model.id)
        setModelsError(null)
        try {
          const { ok, record } = await postJson(SET_MODEL_PATH, { modelId: model.id, enabled: !model.enabled })
          if (!alive.current) return
          if (!ok || record.ok !== true) {
            setModelsError(toError(codeOf(record)))
            return
          }
          setModels(normalizeModels(record))
          void loadStatus()
        } catch {
          if (alive.current) setModelsError(toError('network_error'))
        } finally {
          if (alive.current) setModelBusy(null)
        }
      }, [modelBusy, loadStatus])

      /**
       * 读邀请码与邀请记录。
       *
       * 只在弹窗打开时调用，不做后台轮询：邀请状态的结算由服务端决定，
       * 频繁查询没有意义，还会让「待完成」看起来像卡住。
       */
      const loadInvites = useCallback(async () => {
        setLoadingInvites(true)
        setInvitesError(null)
        try {
          const { ok, record } = await postJson(INVITES_PATH)
          if (!alive.current) return
          if (!ok || record.ok !== true) {
            setInvitesError(toError(codeOf(record)))
            return
          }
          setInvites(normalizeInvites(record.invites))
        } catch {
          if (alive.current) setInvitesError(toError('network_error'))
        } finally {
          if (alive.current) setLoadingInvites(false)
        }
      }, [])

      /** 显式刷新模型池（会真实请求上游）；结束后重读模型目录与本地状态。 */
      const refreshModels = useCallback(async () => {
        if (busy !== null) return
        setBusy('refreshModels')
        setModelsError(null)
        setNotice(null)
        try {
          const { ok, record } = await postJson(REFRESH_MODELS_PATH)
          if (!alive.current) return
          if (!ok || record.ok !== true) {
            setModelsError(toError(codeOf(record)))
            return
          }
          setNotice('已' + ACTIONS.refreshModels.label)
          await loadModels()
          await loadStatus()
        } catch {
          if (alive.current) setModelsError(toError('network_error'))
        } finally {
          if (alive.current) setBusy(null)
        }
      }, [busy, loadModels, loadStatus])

      /**
       * 一次只有一个动作在跑；动作结束再取一次缓存状态。
       *
       * 授权链接只在三种情形下清掉：取消授权、重新发起一次授权、
       * 或状态已确认「不再 pending 且已登录」。普通「检查认证状态」保留它——
       * 用户可能还要再点一次链接。
       */
      const run = useCallback(
        async key => {
          if (busy !== null) return
          const action = ACTIONS[key]
          // 任何动作开始时，上一轮的确认条都作废：它描述的是一次已经过去的状态。
          setConfirming(null)
          setBusy(key)
          setError(null)
          setNotice(null)
          // 新一次授权开始：上一轮的链接立刻作废。
          if (key === 'login') clearAuthorization()
          let next = null
          try {
            const init = { method: 'POST', headers: { accept: 'application/json' } }
            if (key === 'login') {
              init.headers['content-type'] = 'application/json'
              init.body = JSON.stringify({ locale: String(navigator.language || 'zh-CN').slice(0, 16) })
            }
            const { ok, record } = await readJson(await fetch(API + action.path, init))
            if (!alive.current) return
            if (!ok) {
              setError(toError(codeOf(record)))
            } else if (record.error !== undefined && record.error !== null) {
              setError(toError(String(record.error)))
            } else if (key === 'login') {
              const url = safeAuthorizationUrl(record.authorizationUrl)
              if (url === null) setError(toError('untrusted_authorization_url'))
              else setAuthorizationUrl(url)
            } else {
              setNotice('已' + action.label)
            }
            next = await loadStatus()
            if (!alive.current) return
            // 两个动作都可能让 Host 清空模型池，而且要按「实际发生了什么」重画：
            // 退出登录即使失败也已经撤掉了模型（凭据正是要被丢掉的东西），所以
            // 无论成败都要重读模型；账户数字只有成功退出时才被清掉。
            if (key === 'logout' || key === 'resetDevice') {
              void loadModels()
              if (ok && key === 'logout') void loadAccount()
            }
            if (key === 'cancelLogin' || key === 'logout') clearAuthorization()
            else if (next !== null && next.pending !== true && next.authenticated === true) clearAuthorization()
          } catch {
            if (!alive.current) return
            setError(toError('network_error'))
          } finally {
            if (alive.current) setBusy(null)
          }
        },
        [busy, loadStatus, loadModels, loadAccount, clearAuthorization],
      )

      const anyBusy = busy !== null
      const signedIn = status !== null && status.authenticated === true
      const pending = status !== null && status.pending === true

      /**
       * 每个按钮的可用条件：不满足就禁用，避免点了必然失败的动作。
       * 纯 JS 连接下没有本机进程，也没有需要先打开的“连接开关”。
       */
      const can = {
        login: !anyBusy && !signedIn,
        logout: !anyBusy && signedIn,
        cancelLogin: !anyBusy && pending,
        checkAuth: !anyBusy,
        registerDevice: !anyBusy && signedIn,
        // 本地删文件，不联网；没有设备文件时 Host 会如实回答「没删到」。
        resetDevice: !anyBusy,
      }

      /**
       * 两个不可撤销的本地动作各要一次二次确认。
       *
       * 它们删掉的都是本机文件：一次误点会让用户必须重新走一遍浏览器授权，
       * 重新注册设备还可能占用账号的一个设备名额。所以第一次点只换成确认条，
       * 第二次点才真的发 POST。
       */
      const DESTRUCTIVE = Object.freeze({
        logout: {
          confirm: '确认退出？本机会删掉保存的登录，需要重新授权才能再用；已注册的设备会被保留，服务端不会收到通知。',
          cancel: '不退出',
        },
        resetDevice: {
          confirm: '确认重置设备身份？本机会删掉现有设备密钥，下次注册会生成一把新密钥并占用账号的一个设备名额；旧账号上的那条设备记录删不掉。',
          cancel: '不重置',
        },
      })

      const button = (key, primary) =>
        h(
          'button',
          {
            type: 'button',
            style: buttonStyle(primary === true, !can[key]),
            disabled: !can[key],
            onClick: () => {
              if (DESTRUCTIVE[key] !== undefined) {
                setConfirming(current => (current === key ? current : key))
                return
              }
              void run(key)
            },
            title: ACTIONS[key].hint,
          },
          busy === key ? ACTIONS[key].label + '…' : ACTIONS[key].label,
        )

      // 只对当前真的还能执行的动作显示确认条：状态刷新后动作可能已经不可用
      // （例如在别处退出登录了），那时一条「确认退出」没有任何意义。
      const confirmation = confirming === null || can[confirming] !== true ? null : DESTRUCTIVE[confirming]

      return h(
        'div',
        { style: CARD },
        h('div', { style: TITLE }, compact ? 'Croli 积分与模型' : 'Croli 模型服务'),
        h(StatusRows, { status, loading }),
        compact
          ? null
          : h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
              button('login', true),
              button('cancelLogin'),
              button('checkAuth'),
              button('registerDevice'),
              button('logout'),
              button('resetDevice'),
              // 邀请只在已登录时有意义；弹窗承载全部细节，卡片本身不增加常驻内容。
              h(
                'button',
                {
                  type: 'button',
                  style: buttonStyle(false, !signedIn || anyBusy),
                  disabled: !signedIn || anyBusy,
                  onClick: () => {
                    setInvitesOpen(true)
                    // 每次打开都重新读：邀请状态会变化，缓存会让「待完成」看起来卡住。
                    void loadInvites()
                  },
                  title: '查看邀请码与邀请记录（弹窗展示，不占用面板空间）',
                },
                loadingInvites ? '邀请…' : '邀请',
              ),
            ),
        confirmation === null
          ? null
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 8, border: '1px solid ' + C.borderL2, borderRadius: C.radiusSm, padding: 10, background: C.bgLayer2 } },
              h('div', { style: NOTE }, confirmation.confirm),
              h(
                'div',
                { style: { display: 'flex', gap: 8 } },
                h(
                  'button',
                  {
                    type: 'button',
                    style: { ...buttonStyle(true, false), padding: '4px 10px', fontSize: 11 },
                    onClick: () => {
                      const key = confirming
                      setConfirming(null)
                      void run(key)
                    },
                  },
                  ACTIONS[confirming].label,
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    style: { ...buttonStyle(false, false), padding: '4px 10px', fontSize: 11 },
                    onClick: () => setConfirming(null),
                  },
                  confirmation.cancel,
                ),
              ),
            ),
        // 授权与设备注册的副作用差异必须说清，不能让人误以为点一下就等于登录成功。
        compact
          ? null
          : h(
              'div',
              { style: NOTE },
              '本插件用纯 JS 直连，不需要本机 Croli 程序，也没有要手动打开的“连接开关”：'
                + '“浏览器授权”走 PKCE 本地回调（本机监听，约 10 分钟内有效）：点开后在你的浏览器里登录同意即可，'
                + '不用输入任何设备码；回调完成后回到这里点“检查认证状态”确认。'
                + '这里不会自动轮询。检查认证会复用已有令牌，临近到期时自动续期（普通状态读取只取缓存，不联网）。'
                + '首次使用需要先点一次“注册本插件设备”：这是显式动作，可能占用账号的一个设备名额（已有设备会直接复用、不重复登记）。'
                + '换账号：先点“退出登录”，再用新账号走一次“浏览器授权 + 检查认证状态 + 刷新模型”；'
                + '若新账号不接受这台旧设备（提示设备相关错误），再点“重置设备身份”，然后重新注册。',
            ),
        authorizationUrl === null
          ? null
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: NOTE }, '授权链接只在本次显示，请在浏览器里打开它完成登录授权：'),
              h(
                'a',
                {
                  href: authorizationUrl,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  style: { fontSize: 12, color: C.brand, wordBreak: 'break-all' },
                },
                '打开授权页面',
              ),
              h('div', { style: NOTE }, '浏览器完成登录后会自动回调到本机；回到这里点“检查认证状态”确认结果。'),
            ),
        h(AccountBlock, {
          account,
          loading: accountLoading,
          busy: accountBusy,
          error: accountError,
          onRefresh: refreshAccount,
          onCheckIn: checkIn,
        }),
        // 弹窗只回答「我还有多少额度、今天签没签到」；模型管理是插件页/Hub 的事，
        // 在这里重复一遍既占地方又和当前对话无关。
        compact === true
          ? null
          : h(ModelsBlock, {
              models,
              loading: modelsLoading,
              busy: busy === 'refreshModels' ? 'refreshModels' : modelBusy,
              error: modelsError,
              onRefresh: refreshModels,
              onToggle: toggleModel,
            }),
        loading ? h('div', { style: NOTE }, '正在读取本插件缓存的状态…') : null,
        notice === null ? null : h('div', { style: OK }, notice),
        error === null ? null : h('div', { style: ERR }, error.text),
        status === null && !loading && error === null
          ? h('div', { style: WARN }, '宿主侧后台尚未就绪：只能显示未就绪，不会假装成功。')
          : null,
        // 弹窗挂在卡片根节点上：它用 fixed 定位，位置与卡片布局无关，
        // 放在这里也不会给面板增加任何常驻高度。
        compact === true
          ? null
          : h(InvitesDialog, {
              open: invitesOpen,
              data: invites,
              loading: loadingInvites,
              error: invitesError,
              onClose: () => setInvitesOpen(false),
              onRetry: () => void loadInvites(),
            }),
      )
    }

    /** Bundle 配置页里的卡片。 */
    function CroliCard() {
      return h(CroliPanel, { compact: false })
    }

    /** Hub 的 Croli tab 页面：`dsh-connect-hub` 通过 `require('<包名>/client')` 取用。 */
    function CroliPluginPage() {
      return h(CroliPanel, { compact: false })
    }

    /** 输入框弹窗里那份信息面板的定位与配色。 */
    const BADGE_ROOT = { position: 'relative', display: 'inline-flex', alignItems: 'center' }
    const BADGE_BUTTON = {
      appearance: 'none',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 28,
      height: 28,
      padding: 0,
      margin: 0,
      border: '1px solid ' + C.borderL2,
      borderRadius: C.radiusSm,
      background: C.bgLayer1,
      cursor: 'pointer',
      lineHeight: 1,
    }
    const BADGE_PANEL = {
      // 没有原生 top layer 时的回退位置：贴在按钮上方（避免把输入框顶下去）。
      position: 'absolute',
      right: 0,
      bottom: 'calc(100% + 6px)',
      top: 'auto',
      left: 'auto',
      zIndex: 20,
      width: 'min(360px, calc(100vw - 16px))',
      maxHeight: '70vh',
      overflow: 'auto',
      margin: 0,
      padding: 0,
      border: '1px solid ' + C.borderL2,
      borderRadius: C.radiusMd,
      background: C.bgLayer1,
      color: C.labelPrimary,
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
      boxSizing: 'border-box',
    }

    /**
     * 输入框右侧的 Croli 图标与其信息弹窗。
     *
     * 出现条件只看会话模型目录里的当前 provider：`croli` 或 `croli-*`。
     * 订阅走 `useSyncExternalStore`（宿主就是 `SnapshotStore`），不读 DOM、不估位。
     * 弹窗里挂的是同一个 `CroliPanel`，所以打开时也只 GET 本地缓存。
     */
    function CroliComposerBadge({ directory, sessionId, locked }) {
      const provider = useSyncExternalStore(
        useCallback(listener => directory?.subscribe(listener) ?? (() => undefined), [directory]),
        useCallback(() => directory?.getSnapshot()?.current?.provider ?? null, [directory]),
      )
      const mine = typeof provider === 'string' && (provider === CROLI_PROVIDER || provider.startsWith(CROLI_PROVIDER + '-'))

      const [open, setOpen] = useState(false)
      const root = useRef(null)
      const button = useRef(null)
      const panel = useRef(null)
      const panelId = useId()

      // 选中别的 provider 或换会话时收起，避免弹窗描述的模型已经不在。
      useEffect(() => {
        if (!mine) setOpen(false)
      }, [mine])
      useEffect(() => {
        setOpen(false)
      }, [sessionId])

      // 定位、原生 top layer 与关闭手势。输入框卡片会裁剪内容，所以优先 popover。
      useEffect(() => {
        if (!open) return
        const box = panel.current
        const target = button.current
        if (box === null || target === null) return
        const doc = box.ownerDocument
        const view = doc.defaultView
        const inTopLayer = typeof box.showPopover === 'function'
        const place = () => {
          if (!inTopLayer || view === null) return
          const rect = target.getBoundingClientRect()
          const width = Math.min(360, view.innerWidth - 16)
          const above = rect.top >= 320 || rect.top > view.innerHeight - rect.bottom
          const room = above ? rect.top : view.innerHeight - rect.bottom
          box.style.position = 'fixed'
          box.style.width = width + 'px'
          box.style.maxHeight = Math.max(60, room - 14) + 'px'
          box.style.left = Math.max(8, Math.min(rect.right - width, view.innerWidth - width - 8)) + 'px'
          box.style.top = above ? 'auto' : (rect.bottom + 6) + 'px'
          box.style.bottom = above ? (view.innerHeight - rect.top + 6) + 'px' : 'auto'
        }
        place()
        if (inTopLayer) {
          try {
            box.showPopover()
          } catch {
            // 浏览器拒绝进 top layer：去掉 popover 属性退回普通绝对定位，
            // 否则元素会停在 UA 的 `display:none` 上，弹窗永远看不见。
            box.removeAttribute('popover')
          }
        }
        const onPointerDown = event => {
          if (root.current !== null && !root.current.contains(event.target)) setOpen(false)
        }
        const onKeyDown = event => {
          if (event.key === 'Escape') setOpen(false)
        }
        doc.addEventListener('pointerdown', onPointerDown, true)
        doc.addEventListener('keydown', onKeyDown)
        doc.addEventListener('scroll', place, true)
        view?.addEventListener('resize', place)
        return () => {
          doc.removeEventListener('pointerdown', onPointerDown, true)
          doc.removeEventListener('keydown', onKeyDown)
          doc.removeEventListener('scroll', place, true)
          view?.removeEventListener('resize', place)
          if (inTopLayer && box.isConnected && box.matches(':popover-open')) {
            try {
              box.hidePopover()
            } catch {
              // 关闭失败不影响收起：元素本来就要被卸载。
            }
          }
        }
      }, [open])

      if (!mine) return null

      return h(
        'div',
        { style: BADGE_ROOT, ref: root },
        h(
          'button',
          {
            type: 'button',
            ref: button,
            style: BADGE_BUTTON,
            title: 'Croli 积分与模型',
            'aria-label': 'Croli 积分与模型',
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-controls': open ? panelId : undefined,
            disabled: locked === true,
            onClick: () => setOpen(value => !value),
          },
          h('img', {
            src: CROLI_ICON_DATA_URI,
            alt: '',
            'aria-hidden': 'true',
            style: { width: 18, height: 18, display: 'block', borderRadius: 4, objectFit: 'contain' },
          }),
        ),
        open
          ? h(
              'div',
              {
                id: panelId,
                ref: panel,
                style: BADGE_PANEL,
                role: 'dialog',
                'aria-label': 'Croli 积分与模型',
                tabIndex: -1,
                // 有原生 popover 时由 top layer 决定层级，避免被输入框容器的裁剪吃掉。
                popover: 'manual',
              },
              h(CroliPanel, { compact: true }),
            )
          : null,
      )
    }

    return {
      CroliPluginPage,
      CROLI_ICON_DATA_URI,
      inject: ['slots'],
      apply(ctx) {
        // 正规 Bundle 配置槽，keyed by 包名；卡片自己不做副作用，状态靠用户动作推进。
        try {
          ctx.slots.inject('plugins.bundle.config', () =>
            ctx.slots.register({ name: 'plugins.bundle.config', key: 'dsh-croli-connect' }, CroliCard),
          )
        } catch (error) {
          console.error('[dsh-croli-connect] bundle configuration card failed to load:', error)
        }

        // 输入框右侧的信息图标：只在会话选中 croli / croli-* 模型时渲染。
        // `modelDirectories` 按可选服务取用：没有模型选择界面的组合下就没有目录，
        // 图标保持隐藏，而不是在 composer 里抛错。
        try {
          ctx.inject(['slots', 'modelDirectories'], scope => {
            const directories = scope.modelDirectories
            scope.slots.inject('conversation.input.right', () =>
              scope.slots.register({
                name: 'conversation.input.right',
                id: 'dsh-croli-connect:info',
                order: 100,
                inject: sessionId => {
                  let directory
                  try {
                    directory = directories.directoryFor(sessionId)?.store
                  } catch {
                    // 未知会话会让宿主当场报错：这里退化成「无目录」，图标不显示。
                    directory = undefined
                  }
                  return { directory }
                },
              }, CroliComposerBadge),
            )
          })
        } catch (error) {
          console.error('[dsh-croli-connect] composer info badge failed to load:', error)
        }
      },
    }
  },
})
