// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, useEffect, useMemo, useState } from 'react'
import {
  Icon,
  SchemaForm,
  useBots,
  usePluginConfig,
  usePluginContext,
  usePlugins,
  usePluginStatus,
} from '@luckylillia-dev/plugin-sdk/webui'

export const name = '@luckylillia-dev/plugin-matrix-protocol'

const LINKS = [
  { label: 'Matrix 官网', href: 'https://matrix.org' },
  { label: '使用说明', href: 'https://github.com/LuckyLilliaDev/lucky-lillia-plugin-matrix-protocol#readme' },
]

const PRIMARY_FIELDS = ['homeserver', 'accessToken', 'autoJoin']
const ADVANCED_FIELDS = ['syncTimeout', 'mediaMaxSize', 'mediaCacheDays']

const stack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, minWidth: 0 }
const sectionStack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, minWidth: 0 }
const cardPadding = 'clamp(14px, 4vw, 24px)'
const subCardPadding = 'clamp(14px, 4vw, 20px)'
const accordionHeaderPadding = '12px clamp(12px, 3.5vw, 18px)'
const accordionBodyPadding = '16px clamp(12px, 3.5vw, 20px)'
const mutedStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, overflowWrap: 'anywhere', minWidth: 0 }
const errorStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, color: 'rgb(239 68 68)', overflowWrap: 'anywhere', minWidth: 0 }
const actionBtnStyle = { whiteSpace: 'nowrap', flexShrink: 0, maxWidth: '100%' }
const iconBtnStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  whiteSpace: 'nowrap',
  flexShrink: 0,
  maxWidth: '100%',
}

const BADGE_STYLE = {
  green: { color: 'rgb(22 163 74)', background: 'rgba(34, 197, 94, 0.14)' },
  blue: { color: 'rgb(2 132 199)', background: 'rgba(14, 165, 233, 0.14)' },
  amber: { color: 'rgb(217 119 6)', background: 'rgba(245, 158, 11, 0.14)' },
  red: { color: 'rgb(220 38 38)', background: 'rgba(239, 68, 68, 0.14)' },
}

const STATUS_INFO = {
  1: { label: '在线', ...BADGE_STYLE.green },
  2: { label: '连接中', ...BADGE_STYLE.blue },
  3: { label: '断开中', ...BADGE_STYLE.amber },
  4: { label: '重连中', ...BADGE_STYLE.amber },
  0: { label: '离线', ...BADGE_STYLE.red },
}

function statusOf(status) {
  return STATUS_INFO[status] ?? STATUS_INFO[0]
}

function pill(label, palette) {
  return h('span', {
    style: {
      fontSize: 12,
      fontWeight: 500,
      padding: '3px 10px',
      borderRadius: 9999,
      flexShrink: 0,
      whiteSpace: 'nowrap',
      maxWidth: '100%',
      color: palette.color,
      background: palette.background,
    },
  }, label)
}

function Chevron({ open }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 24 24',
    width: 18,
    height: 18,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    style: {
      flexShrink: 0,
      transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
      transition: 'transform 0.18s ease',
    },
  }, h('path', { d: 'm6 9 6 6 6-6' }))
}

function formatBotIdentity(data) {
  const nameText = data.displayName && data.displayName !== data.userId
    ? `${data.displayName}（${data.userId}）`
    : data.userId
  const details = []
  if (data.deviceId) details.push(`设备 ${data.deviceId}`)
  if (typeof data.latency === 'number') details.push(`耗时 ${data.latency} ms`)
  return details.length ? `${nameText}，${details.join('，')}` : nameText
}

function describeProxyPlugin(plugins) {
  if (!plugins) {
    return {
      key: 'loading',
      badge: '检测中',
      palette: BADGE_STYLE.blue,
      text: '正在检测内置「代理」插件状态…',
      action: '',
    }
  }
  const entry = plugins.find(item => item.name === 'builtin:proxy')
  if (!entry || entry.disabled) {
    return {
      key: 'disabled',
      badge: '未启用',
      palette: BADGE_STYLE.amber,
      text: '未启用内置「代理」插件（当前为直连）。如访问 matrix.org 等海外服务器受限，可启用并配置「代理」插件；自建内网 Homeserver 可直接连接。',
      action: '去启用代理',
    }
  }
  if (entry.notice) {
    return {
      key: `notice:${entry.notice}`,
      badge: '待配置',
      palette: BADGE_STYLE.amber,
      text: `「代理」插件已启用，但尚未完成配置：${entry.notice}`,
      action: '去配置代理',
    }
  }
  if (entry.state === 'failed') {
    return {
      key: `failed:${entry.error ?? ''}`,
      badge: '异常',
      palette: BADGE_STYLE.red,
      text: `「代理」插件启动失败${entry.error ? `：${entry.error}` : ''}，请前往插件页检查。`,
      action: '去查看',
    }
  }
  if (entry.state !== 'active') {
    return {
      key: `state:${entry.state}`,
      badge: '启动中',
      palette: BADGE_STYLE.blue,
      text: '「代理」插件正在准备中，就绪后会自动接管 Matrix 请求。',
      action: '查看插件',
    }
  }
  return {
    key: 'active',
    badge: '已启用',
    palette: BADGE_STYLE.green,
    text: '已启用内置「代理」插件，Matrix 的同步、收发消息与媒体下载均自动通过它连接。',
    action: '代理设置',
  }
}

function ProxyStatusBanner({ proxyStatus }) {
  return h('div', {
    className: 'bg-theme-item rounded-xl',
    style: {
      display: 'grid',
      gridTemplateColumns: 'minmax(0, 1fr)',
      gap: 6,
      padding: '12px 14px',
      minWidth: 0,
    },
  },
  h('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '6px 10px',
      flexWrap: 'wrap',
      minWidth: 0,
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
    h('span', { className: 'text-sm font-medium text-theme', style: { whiteSpace: 'nowrap', flexShrink: 0 } }, '网络代理'),
    pill(proxyStatus.badge, proxyStatus.palette),
  ),
  proxyStatus.action && h('a', {
    href: '#plugins',
    className: 'text-xs text-pink-500 hover:underline',
    style: { flexShrink: 0, fontWeight: 500, whiteSpace: 'nowrap' },
  }, proxyStatus.action)),
  h('p', { className: 'text-theme-secondary', style: mutedStyle }, proxyStatus.text))
}

function MatrixLogo({ size = 48 }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 512 512',
    width: size,
    height: size,
    style: {
      display: 'block',
      flexShrink: 0,
      borderRadius: size >= 44 ? 12 : '9999px',
      boxShadow: '0 0 0 1px rgba(128, 128, 128, 0.28)',
    },
    'aria-hidden': 'true',
  },
  h('rect', { width: '512', height: '512', fill: '#000000' }),
  h('g', { transform: 'translate(123.7 104.3) scale(9.5)' },
    h('g', { transform: 'translate(-0.095 0.005)', fill: '#FFFFFF' },
      h('path', { d: 'm27.1 31.2v-30.5h-2.19v-0.732h3.04v32h-3.04v-0.732z' }),
      h('path', {
        d: 'm8.23 10.4v1.54h0.044c0.385-0.564 0.893-1.03 1.49-1.37 0.58-0.323 1.25-0.485 1.99-0.485 0.72 0 1.38 0.14 1.97 0.42 0.595 0.279 1.05 0.771 1.36 1.48 0.338-0.5 0.796-0.941 1.38-1.32 0.58-0.383 1.27-0.574 2.06-0.574 0.602 0 1.16 0.074 1.67 0.22 0.514 0.148 0.954 0.383 1.32 0.707 0.366 0.323 0.653 0.746 0.859 1.27 0.205 0.522 0.308 1.15 0.308 1.89v7.63h-3.13v-6.46c0-0.383-0.015-0.743-0.044-1.08-0.0209-0.307-0.103-0.607-0.242-0.882-0.133-0.251-0.336-0.458-0.584-0.596-0.257-0.146-0.606-0.22-1.05-0.22-0.44 0-0.796 0.085-1.07 0.253-0.272 0.17-0.485 0.39-0.639 0.662-0.159 0.287-0.264 0.602-0.308 0.927-0.052 0.347-0.078 0.697-0.078 1.05v6.35h-3.13v-6.4c0-0.338-7e-3 -0.673-0.021-1-0.0114-0.314-0.0749-0.623-0.188-0.916-0.108-0.277-0.3-0.512-0.55-0.673-0.258-0.168-0.636-0.253-1.14-0.253-0.198 0.0083-0.394 0.042-0.584 0.1-0.258 0.0745-0.498 0.202-0.705 0.374-0.228 0.184-0.422 0.449-0.584 0.794-0.161 0.346-0.242 0.798-0.242 1.36v6.62h-3.13v-11.4z',
      }),
      h('path', { d: 'm0.936 0.732v30.5h2.19v0.732h-3.04v-32h3.03v0.732z' }),
    ),
  ))
}

function SetupGuideBanner() {
  return h('div', {
    className: 'bg-theme-item rounded-xl',
    style: { padding: '12px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 6, minWidth: 0 },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px 8px', flexWrap: 'wrap', minWidth: 0 } },
    h('span', { className: 'text-sm font-medium text-theme' }, '接入说明'),
    pill('非 E2EE 房间', BADGE_STYLE.blue),
  ),
  h('p', { className: 'text-theme-secondary', style: mutedStyle },
    '1. 填写 Homeserver 地址（如 https://matrix.org 或自建 Synapse / Conduit 地址），并为机器人准备独立 Matrix 账号的 Access Token（可在 Element「设置 → 帮助与关于 → 高级 → 访问令牌」查看，或调用 /_matrix/client/v3/login 获取）。'),
  h('p', { className: 'text-theme-secondary', style: mutedStyle },
    '2. 适用范围：本插件零外部加密依赖，仅支持未开启端到端加密（非 E2EE）的普通房间与未加密私聊；加密房间中的 m.room.encrypted 事件会被安全跳过，建议为机器人创建未加密房间。'))
}

function BotStatusCard({ bots }) {
  if (!bots.length) return null
  return h('div', { className: 'card', style: { padding: subCardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 } },
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
      h('span', { className: 'text-sm font-semibold text-theme' }, '连接状态'),
      bots.length > 1 && h('span', { className: 'text-theme-muted', style: { ...mutedStyle, whiteSpace: 'nowrap' } }, `${bots.length} 个机器人`),
    ),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10, minWidth: 0 } },
      bots.map((bot) => {
        const badge = statusOf(bot.status)
        const displayName = bot.name && bot.name !== bot.selfId ? bot.name : bot.selfId
        return h('div', {
          key: bot.sid,
          className: 'bg-theme-item rounded-xl',
          style: { display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', minWidth: 0 },
        },
        bot.avatar
          ? h('img', {
            src: bot.avatar,
            alt: displayName,
            style: { width: 40, height: 40, borderRadius: '9999px', objectFit: 'cover', flexShrink: 0 },
          })
          : h(MatrixLogo, { size: 40 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', {
            className: 'text-sm font-medium text-theme',
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }, displayName),
          h('div', {
            className: 'text-xs text-theme-muted',
            style: { marginTop: 2, overflowWrap: 'anywhere', minWidth: 0 },
          }, bot.selfId),
        ),
        pill(badge.label, badge))
      }),
    ),
    bots.length > 1 && h('p', { className: 'text-theme-muted', style: mutedStyle },
      '当前运行了多个 Matrix 机器人条目；下方配置对应第一个条目，其余条目请在「插件」页管理。'),
  )
}

function useConnectionTest(value, proxyKey) {
  const ctx = usePluginContext()
  const plugin = usePluginStatus()
  const available = !!plugin && !plugin.disabled && plugin.state === 'active'
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState(null)

  const homeserver = value?.homeserver ?? ''
  const accessToken = value?.accessToken ?? ''

  // Clear stale test results once homeserver, access token, or proxy status changes
  useEffect(() => {
    setResult(null)
  }, [homeserver, accessToken, proxyKey])

  const testConnection = async () => {
    if (!value || testing || !available) return
    setTesting(true)
    setResult(null)
    try {
      const data = await ctx.api('/api/matrix/test', { method: 'POST', body: { config: value } })
      setResult({ ok: true, data })
      ctx.toast(`连接成功：${data.displayName || data.userId}`)
    } catch (e) {
      const message = e instanceof Error ? e.message : '连接测试失败'
      setResult({ ok: false, message })
      ctx.toast(message, 'error')
    } finally {
      setTesting(false)
    }
  }

  return { available, testing, result, testConnection }
}

function TestResultNotice({ result }) {
  if (!result) return null
  if (!result.ok) return h('p', { role: 'alert', style: errorStyle }, result.message)
  return h('div', {
    role: 'status',
    'aria-live': 'polite',
    className: 'bg-theme-item rounded-xl',
    style: { padding: '10px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 },
  },
  h('p', { style: { ...mutedStyle, color: 'rgb(22 163 74)', fontWeight: 500 } },
    `连接成功：${formatBotIdentity(result.data)}`),
  result.data?.homeserver && h('p', { className: 'text-theme-muted', style: mutedStyle },
    `Homeserver：${result.data.homeserver}`))
}

function AdvancedSettings({ proxyStatus, formProps, hasAdvancedError }) {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (hasAdvancedError) setOpen(true)
  }, [hasAdvancedError])

  return h('section', {
    className: 'rounded-xl border border-theme-divider',
    style: { overflow: 'hidden', minWidth: 0 },
  },
  h('button', {
    type: 'button',
    'aria-expanded': open,
    onClick: () => setOpen(prev => !prev),
    className: 'text-theme hover:bg-theme-item',
    style: {
      width: '100%',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      padding: accordionHeaderPadding,
      background: 'transparent',
      border: 0,
      cursor: 'pointer',
      textAlign: 'left',
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '2px 10px', flexWrap: 'wrap', flex: 1, minWidth: 0 } },
    h('span', { className: 'text-sm font-semibold text-theme' }, '高级设置'),
    h('span', { className: 'text-theme-muted', style: mutedStyle }, '网络代理、同步超时与媒体缓存'),
  ),
  h('span', { className: 'text-theme-muted', style: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 } },
    h(Chevron, { open }))),
  open && h('div', {
    className: 'border-t border-theme-divider',
    style: { padding: accordionBodyPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, minWidth: 0 },
  },
  h('div', { style: sectionStack },
    h('h5', { className: 'text-xs font-semibold text-theme-secondary', style: { margin: 0 } }, '网络'),
    h(ProxyStatusBanner, { proxyStatus }),
    h(SchemaForm, formProps(['syncTimeout'])),
  ),
  h('div', {
    className: 'border-t border-theme-divider',
    style: { paddingTop: 18, ...sectionStack },
  },
  h('h5', { className: 'text-xs font-semibold text-theme-secondary', style: { margin: 0 } }, '媒体'),
  h(SchemaForm, formProps(['mediaMaxSize', 'mediaCacheDays'])))))
}

function MatrixFormBody({ schema, value, onChange, errors, onClearSecret, proxyStatus }) {
  const hasAdvancedError = Boolean(errors && ADVANCED_FIELDS.some(field => errors[field]))

  const formProps = fields => ({
    schema,
    value,
    onChange,
    errors,
    fields,
    ...(onClearSecret ? { onClearSecret } : {}),
  })

  return h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 18, minWidth: 0 } },
    h(SetupGuideBanner),
    h('div', { style: sectionStack },
      h(SchemaForm, formProps(PRIMARY_FIELDS)),
    ),
    h(AdvancedSettings, { proxyStatus, formProps, hasAdvancedError }),
  )
}

/** Custom editor for the 插件 page config dialog. */
function MatrixConfigEditor({ value, onChange, schema, errors }) {
  const plugins = usePlugins()
  const proxyStatus = useMemo(() => describeProxyPlugin(plugins), [plugins])
  return h(MatrixFormBody, { schema, value, onChange, errors, proxyStatus })
}

function MatrixSettings() {
  const config = usePluginConfig()
  const bots = useBots()
  const plugins = usePlugins()
  const proxyStatus = useMemo(() => describeProxyPlugin(plugins), [plugins])
  const matrixBots = (bots ?? []).filter(bot => bot.platform === 'matrix')
  const test = useConnectionTest(config.value, proxyStatus.key)

  const onSubmit = (event) => {
    event.preventDefault()
    if (!config.value || config.saving) return
    void config.save()
  }

  return h('div', { style: stack },
    h(BotStatusCard, { bots: matrixBots }),
    h('form', { className: 'card', style: { padding: cardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, minWidth: 0 }, onSubmit },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '10px 16px',
          flexWrap: 'wrap',
          minWidth: 0,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12, flex: '1 1 280px', minWidth: 0 } },
        h(MatrixLogo, { size: 44 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('h3', { className: 'text-lg font-semibold text-theme', style: { margin: 0, overflowWrap: 'anywhere' } }, 'Matrix'),
          h('p', { className: 'text-sm text-theme-secondary', style: { margin: '4px 0 0', overflowWrap: 'anywhere' } },
            '用 Homeserver 与 Access Token 接入 Matrix 机器人，插件和 Satori 客户端可在房间和私聊里收发消息'),
        ),
      ),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px 14px', flexWrap: 'wrap', maxWidth: '100%', paddingTop: 2 } },
        LINKS.map(link => h('a', {
          key: link.href,
          href: link.href,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'text-sm text-pink-500 hover:underline',
          style: { display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' },
        }, link.label)),
      )),
      config.error
        ? h('p', { role: 'alert', style: errorStyle }, `加载配置失败：${config.error}`)
        : !config.value
          ? h('p', { className: 'text-sm text-theme-muted', style: { margin: '12px 0' } }, '正在加载配置…')
          : h(MatrixFormBody, {
            schema: config.schema,
            value: config.value,
            onChange: config.setValue,
            errors: config.errors,
            onClearSecret: config.clearSecret,
            proxyStatus,
          }),
      h(TestResultNotice, { result: test.result }),
      config.errors?.[''] && h('p', { role: 'alert', style: errorStyle }, config.errors['']),
      config.value && !config.error && h('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap' },
      },
      h('button', {
        type: 'button',
        onClick: test.testConnection,
        disabled: test.testing || config.saving || !test.available,
        title: test.available
          ? '用当前表单配置测试连通性（自动跟随全局「代理」插件），无需先保存'
          : '启用并加载本插件后可测试连接',
        className: 'btn-glass',
        style: iconBtnStyle,
      },
      h(Icon, { name: 'globe', size: 16 }),
      test.testing ? '正在测试连接…' : '测试连接'),
      h('button', {
        type: 'submit',
        disabled: config.saving,
        className: 'btn-primary',
        style: actionBtnStyle,
      }, config.saving ? '保存中…' : '保存设置')),
    ),
  )
}

/** @type {import('@luckylillia-dev/plugin-sdk/webui').WebUIPlugin} */
export default function apply(ctx) {
  ctx.config(MatrixConfigEditor)
  ctx.page({
    id: 'matrix',
    title: 'Matrix',
    icon: 'globe',
    component: MatrixSettings,
    order: 16,
    settings: true,
  })
}
