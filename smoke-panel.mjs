// 面板半部的离线冒烟：不碰浏览器，只验证 bundle 能被 ModuleLoader 接住、
// apply() 能注册到 sidebar.footer.action、组件在没有 DOM 的情况下也能渲染出树。
// 这里刻意不复刻整个 DOM —— 组件里用到的 document/window 只在 effect 里
// 才碰，SSR 式渲染（不跑 effect）足够验出「注册不上」和「渲染时抛错」两类问题。
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require_ = createRequire(import.meta.url)
const source = readFileSync(new URL('./lib/panel.js', import.meta.url), 'utf8')

let factory = null
let loadedId = ''
const loader = {
  load(entry) {
    loadedId = entry.id
    factory = entry.factory
  },
}

// 极简 react：只要 useState/useRef/useCallback/useEffect/useLayoutEffect 存在，
// 且 createElement 返回可检查的普通对象。
let hookIndex = 0
const hookStore = []
let effectCount = 0
const react = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat() }
  },
  useState(initial) {
    const slot = hookIndex++
    if (!(slot in hookStore)) hookStore[slot] = initial
    return [hookStore[slot], (next) => { hookStore[slot] = next }]
  },
  useRef(initial) {
    const slot = hookIndex++
    if (!(slot in hookStore)) hookStore[slot] = { current: initial }
    return hookStore[slot]
  },
  useCallback(fn) {
    hookIndex++
    return fn
  },
  useEffect(fn) {
    hookIndex++
    effectCount++
    const cleanup = fn()
    return cleanup
  },
  useLayoutEffect(fn) {
    hookIndex++
    effectCount++
    return fn()
  },
}

// 让 bundle 看到它期待的全局环境。effect 里会碰 window 的事件、定时器和 fetch，
// 这里给最小可用替身：不真的轮询、不真的计时，只保证不抛。
globalThis.window = globalThis
globalThis.addEventListener = () => {}
globalThis.removeEventListener = () => {}
globalThis.innerHeight = 900
globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}
globalThis.fetch = async () => ({ ok: true, json: async () => ({ localPeerId: 'p', localLabel: 'l', listen: 'h:1', reachable: [], links: [] }) })
globalThis.__ModuleLoader__ = loader
globalThis.document = {
  visibilityState: 'visible',
  getElementById: () => null,
  createElement: () => ({ id: '', textContent: '', appendChild() {} }),
  head: { appendChild() {} },
}

new Function('window', 'document', source)(globalThis, globalThis.document)

if (factory === null) {
  console.error('FAIL bundle 没有调用 __ModuleLoader__.load')
  process.exit(1)
}
console.log('load id =', loadedId)
if (loadedId !== 'dsh-peer') {
  console.error(`FAIL 模块 id 必须等于包名，实际是 "${loadedId}"`)
  process.exit(1)
}

const bundle = factory((name) => {
  if (name === 'react') return react
  return require_(name)
})

console.log('exports =', Object.keys(bundle))
if (typeof bundle.apply !== 'function') {
  console.error('FAIL 没有导出 apply')
  process.exit(1)
}
if (!Array.isArray(bundle.inject) || !bundle.inject.includes('slots')) {
  console.error('FAIL inject 必须声明 slots')
  process.exit(1)
}

// 注册面：记下插件想挂到哪个槽、注册了什么。
const registered = []
const ctx = {
  slots: {
    inject(name, register) {
      console.log('inject slot =', name)
      register()
    },
    register(options, component) {
      registered.push({ options, component })
      return () => {}
    },
  },
}

bundle.apply(ctx)
if (registered.length !== 1) {
  console.error(`FAIL 期望注册 1 个组件，实际 ${registered.length}`)
  process.exit(1)
}
const { options, component } = registered[0]
console.log('slot =', options.name, '| id =', options.id, '| order =', options.order)
if (options.name !== 'sidebar.footer.action') {
  console.error('FAIL 槽名不对')
  process.exit(1)
}

// 渲染两次：折叠态（只有触发行）与展开态（完整面板）。
hookIndex = 0
const collapsed = component({ wide: true })
const trigger = collapsed.children[0]
console.log('collapsed child =', trigger.type, '| class =', trigger.props.className)
if (trigger.props.className !== 'dp-row') {
  console.error('FAIL 折叠态应当渲染出 .dp-row 触发行')
  process.exit(1)
}

// 展开态：把 open 的 hook 槽位改成 true 再渲染。
hookIndex = 0
hookStore[0] = true
const expanded = component({ wide: true })
const panel = expanded.children[1]
console.log('expanded panel class =', panel && panel.props && panel.props.className)
if (!panel || panel.props.className !== 'dp-panel') {
  console.error('FAIL 展开态应当渲染出 .dp-panel')
  process.exit(1)
}

// 窄栏态（56px rail）不该带上文字标签。
hookIndex = 0
hookStore[0] = false
const rail = component({ wide: false })
const railTrigger = rail.children[0]
const hasLabel = railTrigger.children.some((child) => child && child.props && child.props.className === 'dp-row-label')
if (hasLabel) {
  console.error('FAIL rail 态不该渲染文字标签')
  process.exit(1)
}
console.log('rail data-rail =', railTrigger.props['data-rail'])

console.log(`\nOK  面板 bundle 可加载、可注册、可渲染（触发 ${effectCount} 次 effect）`)
