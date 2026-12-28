// dsh-peer — 浏览器半部（DSH ModuleLoader bundle）
//
// 位置：侧边栏底部（slot: sidebar.footer.action，list 类型），
//       与 Cordis 面板同一排，排在 Settings 上方。
//
// 它显示什么：本机身份 + 每一条寄生链路的双边信息。
//   * 本机：label、peerId、监听地址、其他机器可拨的地址
//   * 每条链路：会话标题、方向（→ 我连出去 / ← 别人连进来）、
//     对端 label + peerId + 真实 socket 地址、连接状态、往返轮次
//
// 数据从哪来：宿主半部挂的只读端点 GET /peer/panel/links（同源，no-store）。
//   这个面板**不**持有任何状态副本 —— 每 2 秒重新拉一次，链路一变就跟着变。
//
// 视觉：按「sidebar.footer.action 插件动作规范 v1」逐项对齐侧边栏「设置」按钮
//   —— label 形态 42px 高 / 圆角 12px / 400 14px/22px / 16×16 图标 / 3px 内退边
//   + background-clip: padding-box；icon 形态 36×36、圆角 12px、18×18 图标。
//   形态由同槽容量规则决定（全有或全无，与本按钮当前形态无关），算不出来就退
//   icon，文字留在 title / aria-label 里。
//
// 结构：触发按钮必须是 footer 行的**直接子项**（槽出口是 display:contents，
//   往上一层不能有普通包裹盒），所以根节点是 Fragment，不是 div。面板本身
//   position:fixed，不占行内空间。
//
// 模块 id 必须等于包名（dsh-peer）。写成别的 id，loader 会认为该 row 没注册，
// 用单资源 URL 再执行一次 bundle，第二次注册直接抛 duplicate factory registration。
window.__ModuleLoader__.load({
	id: "dsh-peer",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		var react = require("react");

		// 面板要按触发行位置定位，必须在 paint 之前量；没有 layoutEffect 就退回 effect。
		var useIsoLayoutEffect = react.useLayoutEffect || react.useEffect;

		var ENDPOINT = "/peer/panel/links";
		var POLL_MS = 2000;
		var STYLE_ID = "dsh-peer-style";

		// ── 规范 v1 常量（与 dsh-chat-import/lib/footer-layout.mjs 同值）──
		var FOOTER_ICON_WIDTH = 36;
		var MAX_LABEL_BOX = 112;
		var COUNT_LIMIT = 2;
		var ROW_GAP = 4;
		var ROW_PADDING = 16;

		function occupiesFooterLane(entry) {
			if (!entry) return false;
			if (entry.position === "fixed" || entry.position === "absolute") return false;
			return entry.width > 0 && entry.height > 0;
		}

		// 以本按钮为锚点量它所在行：向上跳过 display:contents 外壳，行内条目同款展开收集。
		function measureFooterLane(button, view) {
			var facts = { row: null, lane: false, wrapped: false, count: 0, rowWidth: NaN };
			var styleOf = view && typeof view.getComputedStyle === "function" ? view.getComputedStyle.bind(view) : null;
			if (!button || styleOf === null) return facts;
			var node = button;
			while (node && node.parentElement) {
				var row = node.parentElement;
				var cs = styleOf(row);
				if (cs.display === "contents") { node = row; continue; }
				if (cs.display !== "flex" && cs.display !== "inline-flex") {
					if (row.children.length === 1) { node = row; continue; }
					return facts;
				}
				facts.row = row;
				facts.lane = cs.flexDirection.indexOf("row") === 0;
				facts.wrapped = cs.flexWrap !== "nowrap";
				if (!facts.lane) return facts;
				facts.rowWidth = row.clientWidth;
				var count = 1;
				var collect = function (container) {
					for (var i = 0; i < container.children.length; i += 1) {
						var child = container.children[i];
						var childCs = styleOf(child);
						if (childCs.display === "contents") { collect(child); continue; }
						if (child.contains(button)) continue;
						var rect = child.getBoundingClientRect();
						if (!occupiesFooterLane({ position: childCs.position, width: rect.width, height: rect.height })) continue;
						count += 1;
					}
				};
				collect(row);
				facts.count = count;
				return facts;
			}
			return facts;
		}

		function resolveFooterForm(count, rowWidth) {
			if (count <= 0) return "label";
			if (count > COUNT_LIMIT) return "icon";
			if (!isFinite(rowWidth)) return "icon";
			var required = count * MAX_LABEL_BOX + (count - 1) * ROW_GAP + ROW_PADDING;
			return rowWidth >= required ? "label" : "icon";
		}

		function ensureStyle() {
			if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
			var el = document.createElement("style");
			el.id = STYLE_ID;
			el.textContent = [
				// 触发按钮的形态差异（height / padding / 宽度）走内联样式，这里只放
				// 内联写不了的伪类与文字裁切规则。
				".dp-row{-webkit-appearance:none;appearance:none;text-align:left;",
				"transition:background .15s ease,color .15s ease}",
				".dp-row-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",

				// 面板：fixed 定位，因为侧边栏会裁掉溢出内容。
				".dp-panel{position:fixed;z-index:60;width:320px;max-height:70vh;overflow:auto;",
				"padding:10px;border-radius:12px;",
				"background:var(--dsw-alias-bg-layer-1,#1e1f22);",
				"border:1px solid var(--dsw-alias-border-l1,rgba(150,156,166,.28));",
				"box-shadow:0 8px 28px rgba(0,0,0,.32);color:var(--dsw-alias-label-primary,#eceff1);",
				"font-size:12px;line-height:1.5}",
				".dp-head{display:flex;align-items:baseline;gap:6px;margin:0 0 8px;padding:0 2px}",
				".dp-head-title{font-size:12px;font-weight:600;letter-spacing:.01em}",
				".dp-head-note{margin-left:auto;font-size:11px;color:var(--dsw-alias-label-tertiary,#8b9096)}",
				".dp-empty{padding:10px 2px;color:var(--dsw-alias-label-tertiary,#8b9096);font-size:12px}",
				".dp-plugin{margin:0 0 8px;padding:8px;border-radius:8px;",
				"background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.10))}",
				".dp-plugin:last-child{margin-bottom:0}",
				".dp-plugin-title{display:flex;align-items:center;gap:6px;margin-bottom:6px;",
				"font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
				".dp-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#8b9096)}",
				".dp-dot[data-on='1']{background:var(--dsw-alias-state-success-primary,#3fb950)}",
				".dp-role{flex:none;font-size:10px;font-weight:500;padding:1px 5px;border-radius:4px;",
				"background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.22));",
				"color:var(--dsw-alias-label-secondary)}",
				".dp-kv{display:grid;grid-template-columns:auto 1fr;gap:1px 8px;margin:0}",
				".dp-k{color:var(--dsw-alias-label-tertiary,#8b9096);white-space:nowrap}",
				".dp-v{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;",
				"font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px}",
				".dp-sep{height:1px;margin:8px 0;background:var(--dsw-alias-border-l1,rgba(150,156,166,.22))}",
				"@media (prefers-reduced-motion:reduce){.dp-row{transition:none}}",
			].join("");
			document.head.appendChild(el);
		}

		function ShapecIcon(props) {
			// 两个相连的节点：一眼能看出这是「链路」而不是「设置」。
			var size = (props && props.size) || 16;
			return react.createElement(
				"svg",
				{
					width: size,
					height: size,
					viewBox: "0 0 16 16",
					fill: "none",
					"aria-hidden": "true",
					style: { flex: "none", display: "block" },
				},
				react.createElement("circle", { cx: 3.5, cy: 8, r: 2.1, stroke: "currentColor", strokeWidth: 1.4 }),
				react.createElement("circle", { cx: 12.5, cy: 8, r: 2.1, stroke: "currentColor", strokeWidth: 1.4 }),
				react.createElement("path", { d: "M5.6 8h4.8", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round" })
			);
		}

		/** 把对端地址拼成可读串；拿不到就说明还没握完手。 */
		function addressOf(host, port) {
			if (typeof host !== "string" || host === "") return "—";
			if (!port) return host;
			return host.indexOf(":") >= 0 ? "[" + host + "]:" + port : host + ":" + port;
		}

		function KV(_ref) {
			var rows = _ref.rows;
			var children = [];
			for (var i = 0; i < rows.length; i += 1) {
				var row = rows[i];
				if (row === null || row === undefined) continue;
				children.push(
					react.createElement("div", { className: "dp-k", key: "k" + i }, row[0]),
					react.createElement("div", { className: "dp-v", key: "v" + i, title: String(row[1]) }, String(row[1]))
				);
			}
			return react.createElement("div", { className: "dp-kv" }, children);
		}

		function LinkCard(_ref) {
			var link = _ref.link;
			var on = link.connected === true;
			var listener = link.role === "listener";
			return react.createElement(
				"div",
				{ className: "dp-plugin" },
				react.createElement(
					"div",
					{ className: "dp-plugin-title", title: link.title || "" },
					react.createElement("span", { className: "dp-dot", "data-on": on ? "1" : "0" }),
					react.createElement("span", { className: "dp-role" }, listener ? "← 接入" : "→ 拨出"),
					react.createElement("span", null, link.title || link.peerLabel || link.peerId)
				),
				react.createElement(KV, {
					rows: [
						["对方", link.peerLabel],
						["对方 ID", link.peerId],
						["对方地址", addressOf(link.peerAddress, link.peerPort)],
						["本端地址", addressOf(link.localAddress, link.localPort)],
						["往返", (link.turns || 0) + " / " + (link.maxTurns || 0) + " 轮"],
						link.lastError ? ["异常", link.lastError] : null,
					],
				})
			);
		}

		function PeerPanel(props) {
			var wide = props.wide !== false;
			ensureStyle();

			var openPair = react.useState(false);
			var open = openPair[0];
			var setOpen = openPair[1];

			var dataPair = react.useState(null);
			var data = dataPair[0];
			var setData = dataPair[1];

			var errPair = react.useState("");
			var error = errPair[0];
			var setError = errPair[1];

			var buttonRef = react.useRef(null);
			var panelRef = react.useRef(null);

			var anchorPair = react.useState(null);
			var anchor = anchorPair[0];
			var setAnchor = anchorPair[1];

			// 形态（规范 v1）：'label' / 'icon'。判定输入与本按钮当前形态无关，
			// 同槽各插件独立求值即收敛（全有或全无），不会自我振荡。
			var formPair = react.useState(wide ? "label" : "icon");
			var form = formPair[0];
			var setForm = formPair[1];

			// 拉一次状态。失败不清空上一次的结果 —— 短暂抖动不该让面板闪成空白。
			// 失败原因要带上 HTTP 状态码：只有「读取失败」四个字时无法区分
			// 「路由没挂上（404）」「认证没过（401）」和「宿主管线断了」。
			var load = react.useCallback(function () {
				var alive = true;
				fetch(ENDPOINT, { headers: { accept: "application/json" }, cache: "no-store" })
					.then(function (response) {
						return response.text().then(function (text) {
							var body = null;
							try { body = JSON.parse(text); } catch (err) { body = null; }
							return { ok: response.ok, status: response.status, body: body, text: text };
						});
					})
					.then(function (result) {
						if (!alive) return;
						if (!result.ok) {
							var why = (result.body && result.body.error) || result.text.slice(0, 120) || "空响应";
							setError("HTTP " + result.status + " · " + why);
							return;
						}
						if (result.body === null) {
							setError("响应不是 JSON：" + result.text.slice(0, 120));
							return;
						}
						setError("");
						setData(result.body);
					})
					.catch(function (err) {
						if (!alive) return;
						setError((err && err.name ? err.name + " · " : "") + (err && err.message ? err.message : String(err)));
					});
				return function () { alive = false; };
			}, []);

			// 面板常驻轮询。窗口在后台时降频而不是停摆 —— 停掉会让再次聚焦时
			// 停在旧数据上，分不清「没有链路」和「还没拉到」。
			react.useEffect(function () {
				var cancel = load();
				var timer = window.setInterval(function () { load(); }, POLL_MS);
				return function () {
					cancel();
					window.clearInterval(timer);
				};
			}, [load]);

			// 形态判定：量自己所在的那条 footer 行。rail（侧栏收起）恒 icon。
			react.useEffect(function () {
				var button = buttonRef.current;
				if (!button) return undefined;
				var ro = null;
				var mo = null;
				var observed = null;
				var check = function () {
					var facts = measureFooterLane(button, window);
					var mode = (!wide || !facts.lane) ? "icon" : resolveFooterForm(facts.count, facts.rowWidth);
					setForm(function (prev) { return prev === mode ? prev : mode; });
					if (facts.row === observed) return;
					if (ro) ro.disconnect();
					if (mo) mo.disconnect();
					ro = null;
					mo = null;
					observed = facts.row;
					if (!observed) return;
					if (typeof ResizeObserver === "function") {
						ro = new ResizeObserver(check);
						ro.observe(observed);
						ro.observe(button);
					}
					if (typeof MutationObserver === "function") {
						mo = new MutationObserver(check);
						mo.observe(observed, {
							childList: true,
							subtree: true,
							attributes: true,
							attributeFilter: ["style", "class", "hidden"],
						});
					}
				};
				check();
				window.addEventListener("resize", check);
				return function () {
					window.removeEventListener("resize", check);
					if (ro) ro.disconnect();
					if (mo) mo.disconnect();
				};
			}, [wide]);

			// 侧边栏会裁掉溢出内容，面板只能 fixed 定位，贴着触发行往上长。
			useIsoLayoutEffect(function () {
				if (!open) return undefined;
				var place = function () {
					var rect = buttonRef.current && buttonRef.current.getBoundingClientRect();
					if (rect) setAnchor({ left: Math.max(8, rect.left), bottom: window.innerHeight - rect.top + 8 });
				};
				place();
				window.addEventListener("resize", place);
				return function () { window.removeEventListener("resize", place); };
			}, [open]);

			react.useEffect(function () {
				if (!open) return undefined;
				var onDown = function (event) {
					var button = buttonRef.current;
					var panel = panelRef.current;
					if (button && button.contains(event.target)) return;
					if (panel && panel.contains(event.target)) return;
					setOpen(false);
				};
				var onKey = function (event) {
					if (event.key === "Escape") setOpen(false);
				};
				window.addEventListener("pointerdown", onDown, true);
				window.addEventListener("keydown", onKey);
				return function () {
					window.removeEventListener("pointerdown", onDown, true);
					window.removeEventListener("keydown", onKey);
				};
			}, [open]);

			var links = (data && Array.isArray(data.links)) ? data.links : [];
			var live = 0;
			for (var i = 0; i < links.length; i += 1) if (links[i].connected === true) live += 1;

			// rail（wide === false）在第一次 render 就必须是 icon：等 effect 的
			// setForm("icon") 会在收起侧栏的那一帧先闪出文字标签（smoke-panel
			// 的 rail 态断言以及真实浏览器都能看到）。
			var iconOnly = form === "icon" || wide === false;
			var hoverBg = "var(--dsw-alias-interactive-bg-hover)";
			var hint = live > 0 ? live + " 条 peer 链路在线" : "peer 链路";

			// 视觉逐项对齐侧边栏「设置」按钮（规范 v1 §A）：颜色/悬停全走侧边栏同一
			// token，明暗主题下自动一致，不硬编码颜色。
			var triggerStyle = {
				boxSizing: "border-box",
				display: "flex",
				alignItems: "center",
				justifyContent: iconOnly ? "center" : "flex-start",
				gap: iconOnly ? "0" : "6px",
				height: iconOnly ? FOOTER_ICON_WIDTH + "px" : "42px",
				padding: iconOnly ? "0" : "0 9px",
				border: 0,
				borderInline: iconOnly ? "0" : "3px solid transparent",
				backgroundClip: "padding-box",
				borderRadius: "12px",
				margin: "4px 2px",
				background: "transparent",
				color: "var(--dsw-alias-label-primary)",
				fontFamily: "inherit",
				fontSize: "14px",
				fontWeight: 400,
				lineHeight: "22px",
				cursor: "pointer",
				overflow: "hidden",
				whiteSpace: "nowrap",
				flex: iconOnly ? "0 0 auto" : "1 1 auto",
				width: iconOnly ? FOOTER_ICON_WIDTH + "px" : "auto",
				minWidth: iconOnly ? FOOTER_ICON_WIDTH + "px" : "0",
				maxWidth: "100%",
			};

			var trigger = react.createElement(
				"button",
				{
					ref: buttonRef,
					type: "button",
					className: "dp-row",
					style: triggerStyle,
					title: hint,
					"aria-label": hint,
					"aria-expanded": open,
					onClick: function () { setOpen(!open); },
					onMouseEnter: function (e) { e.currentTarget.style.background = hoverBg; },
					onMouseLeave: function (e) { e.currentTarget.style.background = "transparent"; },
					onFocus: function (e) {
						var keyboard = false;
						try { keyboard = e.currentTarget.matches(":focus-visible"); } catch (err) { keyboard = false; }
						if (keyboard) {
							e.currentTarget.style.outline = "2px solid var(--dsw-alias-brand-primary)";
							e.currentTarget.style.outlineOffset = "-2px";
						}
					},
					onBlur: function (e) {
						e.currentTarget.style.outline = "";
						e.currentTarget.style.outlineOffset = "";
					},
				},
				react.createElement(ShapecIcon, { size: iconOnly ? 18 : 16 }),
				iconOnly ? null : react.createElement("span", { className: "dp-row-label" }, "Peer")
			);

			if (!open) {
				return react.createElement(react.Fragment, null, trigger);
			}

			var body;
			if (error !== "") {
				body = react.createElement("div", { className: "dp-empty" }, "读取失败：" + error);
			} else if (data === null) {
				body = react.createElement("div", { className: "dp-empty" }, "读取中…");
			} else if (links.length === 0) {
				body = react.createElement("div", { className: "dp-empty" }, "当前没有寄生会话。用 peer_connect 连出去，或等另一台机器连进来。");
			} else {
				body = links.map(function (link) {
					return react.createElement(LinkCard, { key: link.sessionId, link: link });
				});
			}

			var self = null;
			if (data !== null && error === "") {
				var reachable = Array.isArray(data.reachable) ? data.reachable : [];
				self = react.createElement(
					"div",
					{ className: "dp-plugin" },
					react.createElement(
						"div",
						{ className: "dp-plugin-title" },
						react.createElement("span", { className: "dp-dot", "data-on": "1" }),
						react.createElement("span", null, "本机")
					),
					react.createElement(KV, {
						rows: [
							["名称", data.localLabel || "—"],
							["ID", data.localPeerId || "—"],
							["监听", data.listen || "—"],
							["可拨地址", reachable.length === 0 ? "仅本机（listenHost 是回环）" : reachable.join("  ")],
						],
					})
				);
			}

			var panel = react.createElement(
				"div",
				{
					ref: panelRef,
					className: "dp-panel",
					style: anchor ? { left: anchor.left + "px", bottom: anchor.bottom + "px" } : { left: 8, bottom: 60 },
					role: "dialog",
					"aria-label": "peer 链路",
				},
				react.createElement(
					"div",
					{ className: "dp-head" },
					react.createElement("span", { className: "dp-head-title" }, "Peer 链路"),
					react.createElement("span", { className: "dp-head-note" }, live + " / " + links.length + " 在线")
				),
				body,
				self === null ? null : react.createElement("div", { className: "dp-sep" }),
				self
			);

			return react.createElement(react.Fragment, null, trigger, panel);
		}

		function apply(ctx) {
			try {
				ctx.slots.inject("sidebar.footer.action", function () {
					try {
						return ctx.slots.register(
							{
								name: "sidebar.footer.action",
								id: "peer-links",
								// 排在 Settings 之上、与其它 footer 动作并列。负值靠近面板列表。
								order: -1,
							},
							PeerPanel
						);
					} catch (err) {
						console.warn("[dsh-peer] slot sidebar.footer.action unavailable, skipped:", err && err.message);
						// inject() 的回调必须是同步 disposer 或 disposer iterable；
						// null 不在 SlotInjectionEffect 契约里，返回一个空 disposer。
						return function () {};
					}
				});
			} catch (err) {
				console.warn("[dsh-peer] cannot inject sidebar.footer.action, skipped:", err && err.message);
			}
		}

		exports.apply = apply;
		exports.inject = ["slots"];
		return module.exports;
	},
});
