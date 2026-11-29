/**
 * dsh-croli-connect 的浏览器半身：一张克制的管理卡片。
 *
 * 位置：正规 Bundle 配置槽 `plugins.bundle.config`，key 是包名
 * `dsh-croli-connect`，渲染在插件页里该 bundle 的描述与行列表之间
 * （`PluginConfigViewProps`，view: 'page'）。
 *
 * 边界（故意不做的事）：
 *   · 不自动启用、不自动授权、不自动注册设备、不自动取模型池；只在卡片挂载时
 *     GET 一次本插件的 status（该路由读 Host 侧缓存，不会因此去调授权服务）；
 *   · 不展示账户 sub / email / 任何密钥，不提供密钥输入框；
 *   · 不轮询授权：授权走浏览器 PKCE 本地回调，用户回到卡片点「检查认证状态」才查；
 *   · 不写 localStorage / sessionStorage / console，授权链接只活在本卡片的内存里，
 *     且不做 window.open（异步弹窗会被浏览器拦截）——由用户点链接自己打开；
 *   · 没有"退出登录"按钮，不自动注销账户；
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

    /** 本卡片与 Host 路由共用的前缀；Host 半身必须注册同一组路径。 */
    const API = '/api/croli-connect'

    /**
     * 用户动作清单。method 固定 POST（除 status），path 只来自这张表，
     * 卡片不会拼接任意路径。
     */
    const ACTIONS = Object.freeze({
      start: { path: '/start', label: '启用连接', hint: '只启用本插件的模型连接，不启动本机进程、不联网' },
      stop: { path: '/stop', label: '停用连接', hint: '停用连接并撤销本插件已登记的模型入口' },
      login: { path: '/login', label: '浏览器授权', hint: '由你在浏览器网页里自行完成授权' },
      cancelLogin: { path: '/cancel-login', label: '取消授权', hint: '撤回当前这次浏览器授权' },
      checkAuth: { path: '/check-auth', label: '检查认证状态', hint: '在浏览器完成授权（会回调到本机）后点这里确认；检查会复用已有令牌，临近到期时自动续期' },
      registerDevice: { path: '/register-device', label: '注册本插件设备', hint: '显式发起一次设备注册，可能占用账号的一个设备名额；已有设备会直接复用，不发聊天' },
      refreshModels: { path: '/refresh-models', label: '刷新模型', hint: '用当前登录态查询模型池；不注册设备，也不发聊天请求' },
    })

    /** 受控错误码 → 中文提示。未列出的码只显示码本身，不回显响应正文。 */
    const ERROR_TEXT = Object.freeze({
      not_ready: '后台尚未就绪，宿主侧集成还没完成',
      unavailable: '连不上本插件的后台路由',
      invalid_origin: '本机服务地址不可信，已拒绝',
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
      busy: '上一个操作还没结束',
      http_error: '请求失败',
      network_error: '请求没有发出去或连接中断',
      timeout: '请求超时',
    })

    const TOKEN = /^[a-z0-9_-]{1,32}$/u

    const C = {
      bgLayer1: 'var(--dsw-alias-bg-layer-1, #ffffff)',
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
    }
    const TITLE = { fontSize: 13, fontWeight: 600, color: C.labelPrimary }
    const ROW = { display: 'flex', flexWrap: 'wrap', gap: 16, fontSize: 12, color: C.labelSecondary }
    const NOTE = { fontSize: 12, lineHeight: 1.6, color: C.labelSecondary }
    const ERR = { fontSize: 12, lineHeight: 1.6, color: C.error }
    const OK = { fontSize: 12, lineHeight: 1.6, color: C.success }
    const WARN = { fontSize: 12, lineHeight: 1.6, color: C.warn }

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

    /**
     * 卡片上真正的连接状态：`connectionReady` 为准，旧版 Host 没有该字段时
     * 退回 `processReady`。两者都不是 true 就是未启用——不猜成成功。
     */
    function isConnectionReady(status) {
      if (status === null) return false
      if (status.connectionReady !== undefined) return status.connectionReady === true
      return status.processReady === true
    }

    /**
     * 状态展示只有三项：连接 / 认证 / 模型数量。
     * 字段来自 Host 的 status 契约；缺失或类型不对就是未知，不猜成成功。
     */
    function describe(status) {
      if (status === null) return { connection: '未就绪', auth: '未知', models: '—', tone: C.labelSecondary }
      const ready = isConnectionReady(status)
      const connection = ready ? '已启用' : '未启用'
      let auth = '未知'
      if (status.authenticated === true) auth = '已登录'
      else if (status.pending === true) auth = '授权进行中'
      else if (status.configured === true) auth = '已配置，账号状态待确认'
      const count = Number.isFinite(status.modelCount) && status.modelCount >= 0 ? String(status.modelCount) : '—'
      const tone = ready ? C.success : C.labelSecondary
      return { connection, auth, models: count, tone }
    }

    function Detail({ label, value }) {
      return h(
        'span',
        null,
        h('span', { style: { color: C.labelSecondary } }, label + '：'),
        h('span', { style: { color: C.labelPrimary, fontWeight: 500 } }, value),
      )
    }

    function CroliCard() {
      const [status, setStatus] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [busy, setBusy] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [notice, setNotice] = React.useState(null)
      const [authorizationUrl, setAuthorizationUrl] = React.useState(null)
      const alive = React.useRef(true)

      /** 清掉本次授权链接；不触碰任何已登录状态。 */
      const clearAuthorization = React.useCallback(() => {
        setAuthorizationUrl(null)
      }, [])

      React.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const loadStatus = React.useCallback(async () => {
        try {
          const response = await fetch(API + '/status', { method: 'GET', headers: { accept: 'application/json' } })
          const { ok, status: httpStatus, record } = await readJson(response)
          if (!alive.current) return null
          if (!ok) {
            setStatus(null)
            setError(toError(TOKEN.test(String(record.error ?? '')) ? record.error : 'http_error'))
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

      // 卡片挂载只 GET 一次状态；不轮询授权服务。
      React.useEffect(() => {
        void loadStatus()
      }, [loadStatus])

      /**
       * 一次只有一个动作在跑；动作结束再取一次缓存状态。
       *
       * 授权链接只在四种情形下清掉：用户停用连接、取消授权、重新发起一次授权、
       * 或状态已确认「不再 pending 且已登录」。普通「检查认证状态」保留它——
       * 用户可能还要再点一次链接。
       */
      const run = React.useCallback(
        async (key) => {
          if (busy !== null) return
          const action = ACTIONS[key]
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
            const response = await fetch(API + action.path, init)
            const { ok, record } = await readJson(response)
            if (!alive.current) return
            if (!ok) {
              setError(toError(TOKEN.test(String(record.error ?? '')) ? record.error : 'http_error'))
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
            if (key === 'stop' || key === 'cancelLogin') clearAuthorization()
            else if (next !== null && next.pending !== true && next.authenticated === true) clearAuthorization()
          } catch {
            if (!alive.current) return
            setError(toError('network_error'))
          } finally {
            if (alive.current) setBusy(null)
          }
        },
        [busy, loadStatus, clearAuthorization],
      )

      const view = describe(status)
      const anyBusy = busy !== null
      const ready = isConnectionReady(status)
      const signedIn = status !== null && status.authenticated === true
      const pending = status !== null && status.pending === true

      /**
       * 每个按钮的可用条件：不满足就禁用，避免点了必然失败的动作。
       * 纯 JS 连接下没有本机进程，所以「检查认证」和「浏览器授权」都不要求
       * 先启用连接；「刷新模型」只要已登录即可。
       */
      const can = {
        start: !anyBusy && !ready,
        stop: !anyBusy && (ready || pending),
        login: !anyBusy && !signedIn,
        cancelLogin: !anyBusy && pending,
        checkAuth: !anyBusy,
        registerDevice: !anyBusy && signedIn,
        refreshModels: !anyBusy && signedIn,
      }

      const button = (key, primary) =>
        h(
          'button',
          {
            type: 'button',
            style: buttonStyle(primary === true, !can[key]),
            disabled: !can[key],
            onClick: () => void run(key),
            title: ACTIONS[key].hint,
          },
          busy === key ? ACTIONS[key].label + '…' : ACTIONS[key].label,
        )

      return h(
        'div',
        { style: CARD },
        h('div', { style: TITLE }, 'Croli 模型服务'),
        h(
          'div',
          { style: ROW },
          h(Detail, { label: '连接', value: loading ? '读取中…' : view.connection }),
          h(Detail, { label: '认证', value: loading ? '读取中…' : view.auth }),
          h(Detail, { label: '模型数量', value: loading ? '读取中…' : view.models }),
        ),
        h(
          'div',
          { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
          button('start', true),
          button('stop'),
          button('login', true),
          button('cancelLogin'),
          button('checkAuth'),
          button('registerDevice'),
          button('refreshModels'),
        ),
        // 连接、授权与设备注册的副作用差异必须说清，不能让人误以为点一下就等于登录成功。
        h(
          'div',
          { style: NOTE },
          '本插件用纯 JS 直连，不需要本机 Croli 程序：“启用连接”只开启本插件的模型连接，不启动进程、不联网；'
            + '“浏览器授权”走 PKCE 本地回调（本机监听，约 10 分钟内有效）：点开后在你的浏览器里登录同意即可，'
            + '不用输入任何设备码；回调完成后回到这里点“检查认证状态”确认。'
            + '这里不会自动轮询。检查认证会复用已有令牌，临近到期时自动续期（普通状态读取只取缓存，不联网）。'
            + '“刷新模型”只查询模型池，不会自动注册设备，也不会发聊天请求。'
            + '首次使用需要先点一次“注册本插件设备”：这是显式动作，可能占用账号的一个设备名额（已有设备会直接复用、不重复登记）。',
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
        loading ? h('div', { style: NOTE }, '正在读取本插件缓存的状态…') : null,
        notice === null ? null : h('div', { style: OK }, notice),
        error === null ? null : h('div', { style: ERR }, error.text),
        status === null && !loading && error === null
          ? h('div', { style: WARN }, '宿主侧后台尚未就绪：只能显示未就绪，不会假装成功。')
          : null,
        status !== null && status.modelReady === false
          ? h('div', { style: WARN }, '模型尚未就绪：先启用连接、完成浏览器授权，再点“刷新模型”。')
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 正规 Bundle 配置槽，keyed by 包名；卡片自己不做副作用，状态靠用户动作推进。
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register({ name: 'plugins.bundle.config', key: 'dsh-croli-connect' }, CroliCard),
        )
      },
    }
  },
})
