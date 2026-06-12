// ==UserScript==
// @name         NodeLoc Auto Reader
// @namespace    nodeloc_auto_reader
// @match        https://www.nodeloc.com/*
// @match        https://nodeloc.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @version      1.0.2
// @author       Codex
// @description  自动打开 NodeLoc 帖子，滚动阅读所有楼层，完成后切换到下一个帖子。
// @run-at       document-idle
// ==/UserScript==

(function () {
    "use strict"

    const SCRIPT_NAME = "NodeLoc AutoReader"
    const CONFIG_KEY = "nodelocAutoReaderConfig"
    const STATE_KEY = "nodelocAutoReaderState"
    const HISTORY_KEY = "nodelocAutoReaderHistory"
    const STOPPED_ERROR = "AUTO_READER_STOPPED"

    const DEFAULT_CONFIG = {
        autoReadEnabled: false,
        readCurrentOnOpen: false,
        sourcePath: "/latest",
        skipForumRead: true,
        reportTimings: true,
        minPostReadMs: 1500,
        maxPostReadMs: 3500,
        minTopicReadMs: 10000,
        maxTopicReadMs: 180000,
        minScrollDelayMs: 1500,
        maxScrollDelayMs: 3000,
        minScrollStepPx: 300,
        maxScrollStepPx: 980,
        minTopicGapMs: 4000,
        maxTopicGapMs: 12000,
        restEnabled: true,
        minReadBeforeRestMinutes: 18,
        maxReadBeforeRestMinutes: 35,
        minRestMinutes: 2,
        maxRestMinutes: 8,
        workHoursEnabled: true,
        workStartHour: 8,
        workEndHour: 20,
        maxScanPages: 50,
        queueTargetSize: 30,
        maxTopicsPerRun: 0,
        idleRetryMinutes: 10,
        minTimingBatchSize: 8,
        maxTimingBatchSize: 20,
        minTimingDelayMs: 800,
        maxTimingDelayMs: 1800,
        maxTopicFailures: 2
    }

    const DEFAULT_STATE = {
        running: false,
        queue: [],
        scanPage: 0,
        readInSession: 0,
        currentTopicId: null,
        currentTopicUrl: "",
        lastReadAt: 0,
        lastIdleAt: 0,
        nextRestAt: 0,
        lastRestAt: 0,
        failures: {}
    }

    let statusLabel = null
    let controllerRunning = false
    let retryTimer = null
    let routeListenerReady = false
    let lastUrl = location.href

    function clone(value) {
        return JSON.parse(JSON.stringify(value))
    }

    function getStoredObject(key, fallback) {
        const stored = GM_getValue(key, null)
        if (stored === null || stored === undefined || stored === "") {
            return clone(fallback)
        }

        if (typeof stored === "string") {
            try {
                return { ...clone(fallback), ...JSON.parse(stored) }
            } catch (error) {
                console.warn(`${SCRIPT_NAME}: 配置解析失败，使用默认值`, error)
                return clone(fallback)
            }
        }

        if (typeof stored === "object") {
            return { ...clone(fallback), ...stored }
        }

        return clone(fallback)
    }

    function setStoredObject(key, value) {
        GM_setValue(key, JSON.stringify(value))
    }

    function toNumber(value, fallback, min = 0) {
        const numberValue = Number(value)
        if (!Number.isFinite(numberValue)) return fallback
        return Math.max(min, Math.floor(numberValue))
    }

    function toHour(value, fallback) {
        return Math.min(23, toNumber(value, fallback, 0))
    }

    function normalizeRange(config, minKey, maxKey, minLimit = 0) {
        config[minKey] = toNumber(config[minKey], DEFAULT_CONFIG[minKey], minLimit)
        config[maxKey] = toNumber(config[maxKey], DEFAULT_CONFIG[maxKey], minLimit)
        if (config[maxKey] < config[minKey]) {
            config[maxKey] = config[minKey]
        }
    }

    function sanitizeConfig(rawConfig) {
        const config = { ...DEFAULT_CONFIG, ...rawConfig }
        config.autoReadEnabled = Boolean(config.autoReadEnabled)
        config.readCurrentOnOpen = Boolean(config.readCurrentOnOpen)
        config.skipForumRead = Boolean(config.skipForumRead)
        config.reportTimings = Boolean(config.reportTimings)
        config.restEnabled = Boolean(config.restEnabled)
        config.workHoursEnabled = Boolean(config.workHoursEnabled)
        config.sourcePath = String(config.sourcePath || DEFAULT_CONFIG.sourcePath).replace(/\.json$/i, "")
        if (!config.sourcePath.startsWith("/")) {
            config.sourcePath = `/${config.sourcePath}`
        }

        normalizeRange(config, "minPostReadMs", "maxPostReadMs", 100)
        normalizeRange(config, "minTopicReadMs", "maxTopicReadMs", 1000)
        normalizeRange(config, "minScrollDelayMs", "maxScrollDelayMs", 100)
        normalizeRange(config, "minScrollStepPx", "maxScrollStepPx", 50)
        normalizeRange(config, "minTopicGapMs", "maxTopicGapMs", 0)
        normalizeRange(config, "minReadBeforeRestMinutes", "maxReadBeforeRestMinutes", 1)
        normalizeRange(config, "minRestMinutes", "maxRestMinutes", 1)
        normalizeRange(config, "minTimingBatchSize", "maxTimingBatchSize", 1)
        normalizeRange(config, "minTimingDelayMs", "maxTimingDelayMs", 0)

        config.maxScanPages = toNumber(config.maxScanPages, DEFAULT_CONFIG.maxScanPages, 0)
        config.queueTargetSize = toNumber(config.queueTargetSize, DEFAULT_CONFIG.queueTargetSize, 1)
        config.maxTopicsPerRun = toNumber(config.maxTopicsPerRun, DEFAULT_CONFIG.maxTopicsPerRun, 0)
        config.idleRetryMinutes = toNumber(config.idleRetryMinutes, DEFAULT_CONFIG.idleRetryMinutes, 1)
        config.maxTopicFailures = toNumber(config.maxTopicFailures, DEFAULT_CONFIG.maxTopicFailures, 1)
        config.workStartHour = toHour(config.workStartHour, DEFAULT_CONFIG.workStartHour)
        config.workEndHour = toHour(config.workEndHour, DEFAULT_CONFIG.workEndHour)

        return config
    }

    function getConfig() {
        return sanitizeConfig(getStoredObject(CONFIG_KEY, DEFAULT_CONFIG))
    }

    function saveConfig(config) {
        setStoredObject(CONFIG_KEY, sanitizeConfig(config))
    }

    function getState() {
        const state = getStoredObject(STATE_KEY, DEFAULT_STATE)
        state.queue = Array.isArray(state.queue) ? state.queue : []
        state.failures = state.failures && typeof state.failures === "object" ? state.failures : {}
        state.scanPage = toNumber(state.scanPage, 0, 0)
        state.readInSession = toNumber(state.readInSession, 0, 0)
        state.nextRestAt = toNumber(state.nextRestAt, 0, 0)
        state.lastRestAt = toNumber(state.lastRestAt, 0, 0)
        return state
    }

    function saveState(state) {
        setStoredObject(STATE_KEY, { ...DEFAULT_STATE, ...state })
    }

    function getHistory() {
        return getStoredObject(HISTORY_KEY, {})
    }

    function saveHistory(history) {
        const entries = Object.entries(history)
        if (entries.length > 5000) {
            entries.sort((a, b) => Number(b[1].readAt || 0) - Number(a[1].readAt || 0))
            history = Object.fromEntries(entries.slice(0, 5000))
        }
        setStoredObject(HISTORY_KEY, history)
    }

    function getTopicIdFromUrl(urlString = location.href) {
        try {
            const path = new URL(urlString, location.origin).pathname
            const match = path.match(/^\/t\/(?:[^/]+\/)?(\d+)(?:\/\d+)?\/?$/)
            return match ? match[1] : null
        } catch (error) {
            return null
        }
    }

    function isTopicPage() {
        return Boolean(getTopicIdFromUrl())
    }

    function escapeHtml(value) {
        const div = document.createElement("div")
        div.textContent = String(value ?? "")
        return div.innerHTML
    }

    function stripHtml(value) {
        const div = document.createElement("div")
        div.innerHTML = String(value ?? "")
        return div.textContent.trim()
    }

    function shortText(value, maxLength = 24) {
        const text = String(value || "").trim()
        return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text
    }

    function randomInt(min, max) {
        const safeMin = Math.ceil(Math.min(min, max))
        const safeMax = Math.floor(Math.max(min, max))
        return Math.floor(Math.random() * (safeMax - safeMin + 1)) + safeMin
    }

    function clamp(value, min, max) {
        return Math.min(max, Math.max(min, value))
    }

    function isAutoReadActive() {
        const config = getConfig()
        const state = getState()
        return config.autoReadEnabled && state.running
    }

    function shouldReadCurrentPage(config = getConfig()) {
        return config.autoReadEnabled || (config.readCurrentOnOpen && isTopicPage())
    }

    function isReaderActive() {
        const config = getConfig()
        const state = getState()
        return state.running && shouldReadCurrentPage(config)
    }

    function ensureActive() {
        if (!isReaderActive()) {
            throw new Error(STOPPED_ERROR)
        }
    }

    async function waitOrStop(ms) {
        const endAt = Date.now() + Math.max(0, ms)
        while (Date.now() < endAt) {
            ensureActive()
            await new Promise(resolve => setTimeout(resolve, Math.min(300, endAt - Date.now())))
        }
    }

    function padTwo(value) {
        return String(value).padStart(2, "0")
    }

    function formatHour(hour) {
        return `${padTwo(toHour(hour, 0))}:00`
    }

    function getNonWorkHoursLabel(config) {
        if (config.workStartHour === config.workEndHour) {
            return "全天允许阅读"
        }

        const endTime = formatHour(config.workEndHour)
        const startTime = formatHour(config.workStartHour)
        const nextDayText = config.workStartHour < config.workEndHour ? "次日 " : ""
        return `${endTime} 到${nextDayText}${startTime} 不阅读`
    }

    function formatClock(date) {
        return `${padTwo(date.getHours())}:${padTwo(date.getMinutes())}`
    }

    function getMinuteOfDay(date = new Date()) {
        return date.getHours() * 60 + date.getMinutes()
    }

    function isWithinWorkHours(config = getConfig(), date = new Date()) {
        if (!config.workHoursEnabled) return true

        const start = config.workStartHour * 60
        const end = config.workEndHour * 60
        const current = getMinuteOfDay(date)

        if (start === end) return true
        if (start < end) {
            return current >= start && current < end
        }
        return current >= start || current < end
    }

    function getNextWorkStart(config = getConfig(), now = new Date()) {
        const next = new Date(now)
        next.setHours(config.workStartHour, 0, 0, 0)

        if (isWithinWorkHours(config, now)) {
            return now
        }

        const start = config.workStartHour * 60
        const end = config.workEndHour * 60
        const current = getMinuteOfDay(now)

        if (start < end && current >= start) {
            next.setDate(next.getDate() + 1)
        }

        if (start > end && (current >= start || current < end)) {
            return now
        }

        return next
    }

    async function waitForWorkHours(reason = "") {
        let config = getConfig()
        if (!config.workHoursEnabled) return 0

        let waitedMs = 0
        while (!isWithinWorkHours(config)) {
            ensureActive()

            const nextWorkStart = getNextWorkStart(config)
            const waitMs = Math.max(1000, nextWorkStart.getTime() - Date.now())
            const suffix = reason ? `，${reason}` : ""
            updateStatus(`非工作时间暂停，${formatClock(nextWorkStart)} 后继续${suffix}`, "warning")

            const waitStartedAt = Date.now()
            await waitOrStop(Math.min(waitMs, 60000))
            waitedMs += Date.now() - waitStartedAt
            config = getConfig()
            if (!config.workHoursEnabled) return waitedMs
        }

        if (waitedMs > 0) {
            scheduleNextRest(getState(), config)
            updateStatus("进入工作时间，继续阅读", "running")
        }

        return waitedMs
    }

    function minutesToMs(minutes) {
        return Math.max(0, Number(minutes) || 0) * 60 * 1000
    }

    function scheduleNextRest(state = getState(), config = getConfig(), fromTime = Date.now()) {
        if (!config.restEnabled) {
            state.nextRestAt = 0
            saveState(state)
            return state
        }

        const delayMs = minutesToMs(randomInt(config.minReadBeforeRestMinutes, config.maxReadBeforeRestMinutes))
        state.nextRestAt = fromTime + delayMs
        saveState(state)
        return state
    }

    function ensureRestScheduled(config = getConfig()) {
        if (!config.restEnabled) return

        const state = getState()
        if (!state.nextRestAt) {
            scheduleNextRest(state, config)
        }
    }

    async function maybeTakeRest(reason = "") {
        const config = getConfig()
        if (!config.restEnabled) return 0

        let state = getState()
        if (!state.nextRestAt) {
            state = scheduleNextRest(state, config)
            return 0
        }

        if (Date.now() < state.nextRestAt) return 0

        const restMinutes = randomInt(config.minRestMinutes, config.maxRestMinutes)
        const restMs = minutesToMs(restMinutes)
        const suffix = reason ? `，${reason}` : ""
        state.lastRestAt = Date.now()
        state.nextRestAt = 0
        saveState(state)

        updateStatus(`休息 ${restMinutes} 分钟${suffix}`, "warning")
        const restStartedAt = Date.now()
        await waitOrStop(restMs)
        const restedMs = Date.now() - restStartedAt

        state = getState()
        state.lastRestAt = Date.now()
        scheduleNextRest(state, config)
        updateStatus("休息结束，继续阅读", "running")

        return restedMs
    }

    function clearRetryTimer() {
        if (retryTimer) {
            clearTimeout(retryTimer)
            retryTimer = null
        }
    }

    function createStatusLabel() {
        const existingLabel = document.getElementById("nodelocAutoReaderStatus")
        if (existingLabel) {
            existingLabel.remove()
        }

        const label = document.createElement("span")
        label.id = "nodelocAutoReaderStatus"
        label.title = "NodeLoc 自动阅读设置"
        label.style.cssText = `
            display: inline-flex;
            align-items: center;
            max-width: 260px;
            margin-left: 8px;
            padding: 5px 10px;
            border-radius: 4px;
            background: var(--primary-low, #edf2f7);
            color: var(--primary, #222);
            font-size: 12px;
            font-weight: 600;
            line-height: 1.2;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
            cursor: pointer;
            z-index: 10000;
        `
        label.addEventListener("click", showSettingsUI)

        const header = document.querySelector(".header-buttons")
            || document.querySelector(".d-header-icons")
            || document.querySelector(".d-header .contents")

        if (header) {
            header.appendChild(label)
        } else {
            label.style.position = "fixed"
            label.style.right = "20px"
            label.style.bottom = "20px"
            label.style.boxShadow = "0 4px 18px rgba(0,0,0,.18)"
            document.body.appendChild(label)
        }

        statusLabel = label
        return label
    }

    function updateStatus(text, type = "info") {
        if (!statusLabel || !document.body.contains(statusLabel)) {
            statusLabel = createStatusLabel()
        }

        const colors = {
            info: "var(--primary, #222)",
            success: "#2e8b57",
            warning: "#d98300",
            error: "#dc3545",
            running: "#0b65c2"
        }

        statusLabel.textContent = `${SCRIPT_NAME}: ${text}`
        statusLabel.style.color = colors[type] || colors.info
    }

    function numberInput(id, label, value, min = 0) {
        return `
            <label style="display: flex; flex-direction: column; gap: 5px;">
                <span>${label}</span>
                <input id="${id}" type="number" min="${min}" value="${escapeHtml(value)}"
                       style="padding: 8px; border: 1px solid var(--primary-low, #ddd); border-radius: 4px; background: var(--secondary, #fff); color: var(--primary, #222);">
            </label>
        `
    }

    function showSettingsUI() {
        const oldPanel = document.getElementById("nodelocAutoReaderSettings")
        if (oldPanel) oldPanel.remove()

        const config = getConfig()
        const state = getState()
        const historyCount = Object.keys(getHistory()).length

        const panel = document.createElement("div")
        panel.id = "nodelocAutoReaderSettings"
        panel.style.cssText = `
            position: fixed;
            inset: 0;
            z-index: 100000;
            display: flex;
            align-items: center;
            justify-content: center;
            background: rgba(0, 0, 0, .45);
            color: var(--primary, #222);
        `

        panel.innerHTML = `
            <div style="
                width: min(640px, calc(100vw - 24px));
                max-height: calc(100vh - 24px);
                overflow: auto;
                padding: 22px;
                border-radius: 10px;
                background: var(--secondary, #fff);
                box-shadow: 0 10px 36px rgba(0,0,0,.28);
                border: 1px solid var(--primary-low, #ddd);
                box-sizing: border-box;
            ">
                <h3 style="margin: 0 0 16px; text-align: center;">NodeLoc 自动阅读设置</h3>
                <div style="display: grid; gap: 14px;">
                    <label style="display: flex; align-items: center; gap: 8px;">
                        <input id="autoReadEnabled" type="checkbox" ${config.autoReadEnabled ? "checked" : ""} style="transform: scale(1.2);">
                        <span>开启自动阅读帖子</span>
                    </label>
                    <label style="display: flex; align-items: center; gap: 8px;">
                        <input id="readCurrentOnOpen" type="checkbox" ${config.readCurrentOnOpen ? "checked" : ""} style="transform: scale(1.2);">
                        <span>打开帖子后自动阅读当前帖</span>
                    </label>
                    <label style="display: flex; align-items: center; gap: 8px;">
                        <input id="skipForumRead" type="checkbox" ${config.skipForumRead ? "checked" : ""} style="transform: scale(1.2);">
                        <span>跳过论坛已读帖子</span>
                    </label>
                    <label style="display: flex; align-items: center; gap: 8px;">
                        <input id="reportTimings" type="checkbox" ${config.reportTimings ? "checked" : ""} style="transform: scale(1.2);">
                        <span>阅读过程中分批同步楼层进度</span>
                    </label>
                    <label style="display: flex; align-items: center; gap: 8px;">
                        <input id="restEnabled" type="checkbox" ${config.restEnabled ? "checked" : ""} style="transform: scale(1.2);">
                        <span>连续阅读一段时间后随机休息</span>
                    </label>
                    <label style="display: flex; align-items: center; gap: 8px;">
                        <input id="workHoursEnabled" type="checkbox" ${config.workHoursEnabled ? "checked" : ""} style="transform: scale(1.2);">
                        <span>${escapeHtml(getNonWorkHoursLabel(config))}</span>
                    </label>
                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                        ${numberInput("minPostReadMs", "每楼最短阅读(ms)", config.minPostReadMs, 100)}
                        ${numberInput("maxPostReadMs", "每楼最长阅读(ms)", config.maxPostReadMs, 100)}
                    </div>
                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                        ${numberInput("minTopicReadMs", "单帖最短停留(ms)", config.minTopicReadMs, 1000)}
                        ${numberInput("maxTopicReadMs", "单帖最长停留(ms)", config.maxTopicReadMs, 1000)}
                    </div>
                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                        ${numberInput("minTopicGapMs", "帖子切换最短间隔(ms)", config.minTopicGapMs, 0)}
                        ${numberInput("maxTopicGapMs", "帖子切换最长间隔(ms)", config.maxTopicGapMs, 0)}
                    </div>
                    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                        ${numberInput("maxScanPages", "取帖页数上限(0=不限制)", config.maxScanPages, 0)}
                        ${numberInput("maxTopicsPerRun", "本轮最多阅读(0=不限制)", config.maxTopicsPerRun, 0)}
                    </div>
                    <details>
                        <summary style="cursor: pointer;">高级参数</summary>
                        <div style="display: grid; gap: 10px; margin-top: 10px;">
                            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                                ${numberInput("minScrollDelayMs", "滚动最短间隔(ms)", config.minScrollDelayMs, 100)}
                                ${numberInput("maxScrollDelayMs", "滚动最长间隔(ms)", config.maxScrollDelayMs, 100)}
                            </div>
                            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                                ${numberInput("minScrollStepPx", "滚动最小距离(px)", config.minScrollStepPx, 50)}
                                ${numberInput("maxScrollStepPx", "滚动最大距离(px)", config.maxScrollStepPx, 50)}
                            </div>
                            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                                ${numberInput("queueTargetSize", "队列缓存数量", config.queueTargetSize, 1)}
                                ${numberInput("idleRetryMinutes", "无帖后重试(分钟)", config.idleRetryMinutes, 1)}
                            </div>
                            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                                ${numberInput("minReadBeforeRestMinutes", "休息前最短阅读(分钟)", config.minReadBeforeRestMinutes, 1)}
                                ${numberInput("maxReadBeforeRestMinutes", "休息前最长阅读(分钟)", config.maxReadBeforeRestMinutes, 1)}
                            </div>
                            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                                ${numberInput("minRestMinutes", "最短休息(分钟)", config.minRestMinutes, 1)}
                                ${numberInput("maxRestMinutes", "最长休息(分钟)", config.maxRestMinutes, 1)}
                            </div>
                            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                                ${numberInput("workStartHour", "开始阅读小时(0-23)", config.workStartHour, 0)}
                                ${numberInput("workEndHour", "停止阅读小时(0-23)", config.workEndHour, 0)}
                            </div>
                            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                                ${numberInput("minTimingBatchSize", "上报最小批量", config.minTimingBatchSize, 1)}
                                ${numberInput("maxTimingBatchSize", "上报最大批量", config.maxTimingBatchSize, 1)}
                            </div>
                            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
                                ${numberInput("minTimingDelayMs", "上报最短间隔(ms)", config.minTimingDelayMs, 0)}
                                ${numberInput("maxTimingDelayMs", "上报最长间隔(ms)", config.maxTimingDelayMs, 0)}
                            </div>
                        </div>
                    </details>
                    <div style="font-size: 12px; color: var(--primary-medium, #666); line-height: 1.6;">
                        当前队列：${state.queue.length}，本轮已读：${state.readInSession}，本地已读记录：${historyCount}
                    </div>
                    <div style="display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; margin-top: 4px;">
                        <button id="saveSettings" style="padding: 9px 16px; border: none; border-radius: 6px; background: #0b65c2; color: white; cursor: pointer;">保存</button>
                        <button id="startAutoRead" style="padding: 9px 16px; border: none; border-radius: 6px; background: #2e8b57; color: white; cursor: pointer;">开始</button>
                        <button id="stopAutoRead" style="padding: 9px 16px; border: none; border-radius: 6px; background: #d98300; color: white; cursor: pointer;">停止</button>
                        <button id="resetProgress" style="padding: 9px 16px; border: none; border-radius: 6px; background: #6c757d; color: white; cursor: pointer;">清空进度</button>
                        <button id="closeSettings" style="padding: 9px 16px; border: none; border-radius: 6px; background: #dc3545; color: white; cursor: pointer;">关闭</button>
                    </div>
                </div>
            </div>
        `

        document.body.appendChild(panel)

        panel.addEventListener("click", event => {
            if (event.target === panel) panel.remove()
        })

        document.getElementById("closeSettings").addEventListener("click", () => panel.remove())
        document.getElementById("startAutoRead").addEventListener("click", () => {
            startAutoRead(true)
            panel.remove()
        })
        document.getElementById("stopAutoRead").addEventListener("click", () => {
            stopAutoRead()
            panel.remove()
        })
        document.getElementById("resetProgress").addEventListener("click", () => {
            resetProgress()
            panel.remove()
        })
        document.getElementById("saveSettings").addEventListener("click", () => {
            const readNumber = id => document.getElementById(id).value
            const newConfig = {
                ...config,
                autoReadEnabled: document.getElementById("autoReadEnabled").checked,
                readCurrentOnOpen: document.getElementById("readCurrentOnOpen").checked,
                skipForumRead: document.getElementById("skipForumRead").checked,
                reportTimings: document.getElementById("reportTimings").checked,
                restEnabled: document.getElementById("restEnabled").checked,
                workHoursEnabled: document.getElementById("workHoursEnabled").checked,
                minPostReadMs: readNumber("minPostReadMs"),
                maxPostReadMs: readNumber("maxPostReadMs"),
                minTopicReadMs: readNumber("minTopicReadMs"),
                maxTopicReadMs: readNumber("maxTopicReadMs"),
                minTopicGapMs: readNumber("minTopicGapMs"),
                maxTopicGapMs: readNumber("maxTopicGapMs"),
                maxScanPages: readNumber("maxScanPages"),
                maxTopicsPerRun: readNumber("maxTopicsPerRun"),
                minScrollDelayMs: readNumber("minScrollDelayMs"),
                maxScrollDelayMs: readNumber("maxScrollDelayMs"),
                minScrollStepPx: readNumber("minScrollStepPx"),
                maxScrollStepPx: readNumber("maxScrollStepPx"),
                queueTargetSize: readNumber("queueTargetSize"),
                idleRetryMinutes: readNumber("idleRetryMinutes"),
                minReadBeforeRestMinutes: readNumber("minReadBeforeRestMinutes"),
                maxReadBeforeRestMinutes: readNumber("maxReadBeforeRestMinutes"),
                minRestMinutes: readNumber("minRestMinutes"),
                maxRestMinutes: readNumber("maxRestMinutes"),
                workStartHour: readNumber("workStartHour"),
                workEndHour: readNumber("workEndHour"),
                minTimingBatchSize: readNumber("minTimingBatchSize"),
                maxTimingBatchSize: readNumber("maxTimingBatchSize"),
                minTimingDelayMs: readNumber("minTimingDelayMs"),
                maxTimingDelayMs: readNumber("maxTimingDelayMs")
            }

            saveConfig(newConfig)
            if (newConfig.autoReadEnabled) {
                startAutoRead(false)
            } else if (newConfig.readCurrentOnOpen && isTopicPage()) {
                startCurrentTopicRead()
            } else {
                stopRunner()
            }
            panel.remove()
            updateStatus("设置已保存", "success")
        })
    }

    function stopRunner() {
        const state = getState()
        state.running = false
        state.currentTopicId = null
        state.currentTopicUrl = ""
        state.nextRestAt = 0
        saveState(state)
        clearRetryTimer()
    }

    function startCurrentTopicRead() {
        const config = getConfig()
        config.readCurrentOnOpen = true
        saveConfig(config)

        if (!isTopicPage()) {
            if (!config.autoReadEnabled) {
                stopRunner()
            }
            updateStatus(config.autoReadEnabled ? "自动阅读运行中" : "当前帖自动阅读待命", "info")
            return
        }

        const state = getState()
        state.running = true
        state.currentTopicId = getTopicIdFromUrl()
        state.currentTopicUrl = location.href
        state.nextRestAt = 0
        saveState(state)
        ensureRestScheduled(config)

        clearRetryTimer()
        updateStatus("开始阅读当前帖", "running")
        setTimeout(runController, 500)
    }

    function startAutoRead(resetSession) {
        const config = getConfig()
        config.autoReadEnabled = true
        saveConfig(config)

        const state = getState()
        state.running = true
        state.currentTopicId = null
        state.currentTopicUrl = ""
        state.nextRestAt = 0
        state.failures = {}
        if (resetSession) {
            state.readInSession = 0
            state.scanPage = 0
        }
        saveState(state)
        ensureRestScheduled(config)

        clearRetryTimer()
        updateStatus("自动阅读已开启", "running")
        setTimeout(runController, 500)
    }

    function stopAutoRead() {
        const config = getConfig()
        config.autoReadEnabled = false
        config.readCurrentOnOpen = false
        saveConfig(config)

        stopRunner()
        updateStatus("自动阅读已停止", "info")
    }

    function resetProgress() {
        if (!confirm("确定要清空自动阅读进度和队列吗？")) {
            return
        }
        setStoredObject(HISTORY_KEY, {})
        const state = getState()
        state.queue = []
        state.scanPage = 0
        state.readInSession = 0
        state.currentTopicId = null
        state.currentTopicUrl = ""
        state.nextRestAt = 0
        state.lastRestAt = 0
        state.failures = {}
        saveState(state)
        updateStatus("进度已清空", "success")
    }

    function getHighestPostNumber(topic) {
        return toNumber(
            topic.highest_post_number
                || topic.highestPostNumber
                || topic.posts_count
                || topic.postsCount
                || (Number(topic.reply_count || 0) + 1),
            1,
            1
        )
    }

    function normalizeTopic(topic) {
        if (!topic || !topic.id) return null
        const id = String(topic.id)
        const slug = topic.slug || "topic"
        const title = topic.title || stripHtml(topic.fancy_title) || `Topic ${id}`
        const highestPostNumber = getHighestPostNumber(topic)
        const postsCount = toNumber(topic.posts_count || topic.postsCount || highestPostNumber, highestPostNumber, 1)
        const lastReadPostNumber = toNumber(topic.last_read_post_number || topic.lastReadPostNumber, 0, 0)

        return {
            id,
            slug,
            title,
            highestPostNumber,
            postsCount,
            lastReadPostNumber,
            url: topic.url || `${location.origin}/t/${slug}/${id}`,
            bumpedAt: topic.bumped_at || topic.last_posted_at || "",
            createdAt: topic.created_at || ""
        }
    }

    function isTopicReadInHistory(topicId, highestPostNumber, history = getHistory()) {
        const item = history[String(topicId)]
        return Boolean(item && Number(item.highestPostNumber || 0) >= Number(highestPostNumber || 1))
    }

    function shouldSkipTopic(topic, history, config, state = getState()) {
        if (!topic) return true
        if (isTopicReadInHistory(topic.id, topic.highestPostNumber, history)) return true
        if (config.skipForumRead && topic.lastReadPostNumber >= topic.highestPostNumber) return true

        const failure = state.failures[String(topic.id)]
        if (failure && Number(failure.count || 0) >= config.maxTopicFailures) return true

        return false
    }

    function dedupeTopics(topics) {
        const seen = new Set()
        return topics.filter(topic => {
            if (!topic || seen.has(String(topic.id))) return false
            seen.add(String(topic.id))
            return true
        })
    }

    async function fetchTopicList(page, config) {
        const path = config.sourcePath.replace(/\.json$/i, "")
        const url = page > 0
            ? `${location.origin}${path}.json?page=${page}`
            : `${location.origin}${path}.json`

        const response = await fetch(url, {
            method: "GET",
            headers: { "Accept": "application/json" },
            credentials: "include"
        })

        if (!response.ok) {
            throw new Error(`取帖失败 HTTP ${response.status}`)
        }

        const data = await response.json()
        return data.topic_list && Array.isArray(data.topic_list.topics)
            ? data.topic_list.topics
            : []
    }

    async function replenishQueue(state, config, history) {
        let scannedPages = 0

        while (state.queue.length < config.queueTargetSize) {
            ensureActive()

            if (config.maxScanPages > 0 && state.scanPage >= config.maxScanPages) {
                state.scanPage = 0
                break
            }

            const page = state.scanPage || 0
            updateStatus(`取帖列表第 ${page + 1} 页`, "running")

            const topics = await fetchTopicList(page, config)
            state.scanPage = page + 1
            scannedPages += 1

            if (!topics.length) {
                state.scanPage = 0
                break
            }

            const queueIds = new Set(state.queue.map(topic => String(topic.id)))
            const additions = topics
                .map(normalizeTopic)
                .filter(topic => topic && !queueIds.has(topic.id))
                .filter(topic => !shouldSkipTopic(topic, history, config, state))

            state.queue.push(...additions)
            state.queue = dedupeTopics(state.queue)
            saveState(state)

            if (state.queue.length > 0 || additions.length > 0) {
                break
            }

            if (config.maxScanPages === 0 && scannedPages >= 200) {
                break
            }
        }

        saveState(state)
        return state.queue.length > 0
    }

    async function getNextTopic() {
        const config = getConfig()
        const history = getHistory()
        let state = getState()
        state.queue = dedupeTopics(state.queue.map(normalizeTopic).filter(Boolean))

        while (true) {
            ensureActive()

            while (state.queue.length > 0) {
                const topic = normalizeTopic(state.queue.shift())
                if (!shouldSkipTopic(topic, history, config, state)) {
                    saveState(state)
                    return topic
                }
            }

            state.queue = []
            const hasQueue = await replenishQueue(state, config, history)
            state = getState()
            if (!hasQueue) {
                state.scanPage = 0
                saveState(state)
                return null
            }
        }
    }

    async function openNextTopicOrIdle() {
        const config = getConfig()
        await waitForWorkHours("打开下一帖前")
        await maybeTakeRest("打开下一帖前")
        const topic = await getNextTopic()

        if (!topic) {
            const state = getState()
            state.lastIdleAt = Date.now()
            state.scanPage = 0
            saveState(state)
            updateStatus(`暂无待读帖子，${config.idleRetryMinutes} 分钟后重试`, "warning")

            clearRetryTimer()
            retryTimer = setTimeout(() => {
                if (isAutoReadActive()) runController()
            }, config.idleRetryMinutes * 60 * 1000)
            return
        }

        const state = getState()
        state.currentTopicId = topic.id
        state.currentTopicUrl = topic.url
        saveState(state)

        updateStatus(`打开 ${shortText(topic.title)}`, "running")
        location.assign(topic.url)
    }

    async function waitForTopicDom(timeoutMs = 45000) {
        const startAt = Date.now()
        while (Date.now() - startAt < timeoutMs) {
            ensureActive()
            if (document.querySelector(".topic-post, article[data-post-id], .post-stream")) {
                return
            }
            await waitOrStop(500)
        }
        throw new Error("等待帖子页面加载超时")
    }

    function getCurrentTopicJsonUrl(topicId) {
        const parts = location.pathname.split("/").filter(Boolean)
        if (parts[0] === "t") {
            if (parts.length >= 3 && /^\d+$/.test(parts[2])) {
                return `${location.origin}/t/${parts[1]}/${parts[2]}.json`
            }
            if (parts.length >= 2 && /^\d+$/.test(parts[1])) {
                return `${location.origin}/t/${parts[1]}.json`
            }
        }
        return `${location.origin}/t/${topicId}.json`
    }

    function parseTimelineTotal() {
        const repliesElement = document.querySelector(".timeline-replies")
        if (!repliesElement) return 0
        const match = repliesElement.textContent.trim().match(/\/\s*(\d+)/)
        return match ? toNumber(match[1], 0, 0) : 0
    }

    async function fetchCurrentTopicMeta(topicId) {
        const response = await fetch(getCurrentTopicJsonUrl(topicId), {
            method: "GET",
            headers: { "Accept": "application/json" },
            credentials: "include"
        })

        if (!response.ok) {
            throw new Error(`读取帖子信息失败 HTTP ${response.status}`)
        }

        const data = await response.json()
        const highestPostNumber = getHighestPostNumber(data)
        const timelineTotal = parseTimelineTotal()
        return {
            id: String(data.id || topicId),
            title: data.title || document.title || `Topic ${topicId}`,
            highestPostNumber,
            postsCount: toNumber(data.posts_count || timelineTotal || highestPostNumber, highestPostNumber, 1)
        }
    }

    function getLoadedPostCount() {
        const posts = document.querySelectorAll(".topic-post, article[data-post-id]")
        return posts.length
    }

    function getScrollDistanceToBottom() {
        const doc = document.documentElement
        return Math.max(0, doc.scrollHeight - window.scrollY - window.innerHeight)
    }

    function isNearBottom() {
        return getScrollDistanceToBottom() < 90
    }

    function getScrollPercent() {
        const doc = document.documentElement
        const maxScroll = Math.max(1, doc.scrollHeight - window.innerHeight)
        return Math.min(100, Math.max(0, Math.round((window.scrollY / maxScroll) * 100)))
    }

    function scrollOneStep(config, elapsedMs, targetReadMs) {
        const distance = getScrollDistanceToBottom()
        if (distance <= 0) return

        const averageDelay = Math.max(1, (config.minScrollDelayMs + config.maxScrollDelayMs) / 2)
        const remainingMs = Math.max(averageDelay, targetReadMs - elapsedMs)
        const estimatedSteps = Math.max(1, Math.ceil(remainingMs / averageDelay))
        const guidedStep = Math.ceil(distance / estimatedSteps)
        const jitterRange = Math.floor((config.maxScrollStepPx - config.minScrollStepPx) * 0.3)
        const jitter = jitterRange > 0 ? randomInt(-jitterRange, jitterRange) : 0
        const step = Math.min(distance, clamp(guidedStep + jitter, config.minScrollStepPx, config.maxScrollStepPx))

        window.scrollBy({ top: step, behavior: "smooth" })
    }

    function getTargetReadMs(meta, config) {
        const perPostMs = randomInt(config.minPostReadMs, config.maxPostReadMs)
        const estimated = Math.max(meta.postsCount || 1, 1) * perPostMs
        return Math.min(config.maxTopicReadMs, Math.max(config.minTopicReadMs, estimated))
    }

    function getCsrfToken() {
        const csrfElement = document.querySelector("meta[name=csrf-token]")
        return csrfElement ? csrfElement.getAttribute("content") : ""
    }

    function getPostNumberFromElement(element) {
        const node = element.matches("[data-post-number]")
            ? element
            : element.querySelector("[data-post-number]")
        const value = node ? node.getAttribute("data-post-number") : element.getAttribute("data-post-number")
        const numberValue = Number(value)
        if (Number.isFinite(numberValue) && numberValue > 0) {
            return Math.floor(numberValue)
        }

        return 0
    }

    function getHighestReadPostNumberFromDom() {
        const elements = Array.from(document.querySelectorAll("[data-post-number], .topic-post, article[data-post-id]"))
        let highest = 0

        elements.forEach(element => {
            const postNumber = getPostNumberFromElement(element)
            if (!postNumber) return

            const rect = element.getBoundingClientRect()
            const hasReachedReadingLine = rect.top <= window.innerHeight * 0.88
            const notFarAboveViewport = rect.bottom >= -window.innerHeight * 1.5
            if (hasReachedReadingLine && notFarAboveViewport) {
                highest = Math.max(highest, postNumber)
            }
        })

        return highest
    }

    function estimateReadThroughPostNumber(meta) {
        const highestPostNumber = Math.max(1, meta.highestPostNumber || meta.postsCount || 1)
        const doc = document.documentElement
        const progress = clamp((window.scrollY + window.innerHeight * 0.82) / Math.max(1, doc.scrollHeight), 0, 1)
        return clamp(Math.ceil(progress * highestPostNumber), 1, highestPostNumber)
    }

    function getReadThroughPostNumber(meta) {
        const highestPostNumber = Math.max(1, meta.highestPostNumber || meta.postsCount || 1)
        if (isNearBottom()) {
            return highestPostNumber
        }

        const domPostNumber = getHighestReadPostNumberFromDom()
        if (domPostNumber > 0) {
            return clamp(domPostNumber, 1, highestPostNumber)
        }

        return estimateReadThroughPostNumber(meta)
    }

    async function sendTimingBatch(topicId, startPostNumber, endPostNumber, csrfToken, config) {
        const params = new URLSearchParams()
        let topicTime = 0

        for (let postNumber = startPostNumber; postNumber <= endPostNumber; postNumber += 1) {
            const readMs = randomInt(config.minPostReadMs, config.maxPostReadMs)
            params.append(`timings[${postNumber}]`, String(readMs))
            topicTime += readMs
        }

        params.append("topic_time", String(topicTime))
        params.append("topic_id", String(topicId))

        const response = await fetch(`${location.origin}/topics/timings`, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                "X-CSRF-Token": csrfToken,
                "X-Requested-With": "XMLHttpRequest"
            },
            body: params,
            credentials: "include"
        })

        if (!response.ok) {
            throw new Error(`阅读进度同步失败 HTTP ${response.status}`)
        }
    }

    function createTimingReporter(meta, config) {
        const csrfToken = getCsrfToken()
        const highestPostNumber = Math.max(1, meta.highestPostNumber || meta.postsCount || 1)
        let nextPostNumber = 1
        let hasSynced = false
        let enabled = Boolean(config.reportTimings && csrfToken)

        if (config.reportTimings && !csrfToken) {
            updateStatus("缺少 CSRF，跳过阅读进度同步", "warning")
        }

        return {
            async reportThrough(targetPostNumber) {
                if (!enabled) {
                    return hasSynced
                }

                const target = clamp(Math.floor(Number(targetPostNumber) || 0), nextPostNumber - 1, highestPostNumber)
                while (nextPostNumber <= target) {
                    ensureActive()

                    const batchSize = randomInt(config.minTimingBatchSize, config.maxTimingBatchSize)
                    const start = nextPostNumber
                    const end = Math.min(target, nextPostNumber + batchSize - 1)

                    updateStatus(`阅读并同步楼层 ${start}-${end}/${highestPostNumber}`, "running")
                    await sendTimingBatch(meta.id, start, end, csrfToken, config)

                    hasSynced = true
                    nextPostNumber = end + 1
                    if (nextPostNumber <= target) {
                        await waitOrStop(randomInt(config.minTimingDelayMs, config.maxTimingDelayMs))
                    }
                }

                return hasSynced
            },
            disable() {
                enabled = false
            },
            hasSynced() {
                return hasSynced
            }
        }
    }

    function markTopicRead(meta) {
        const history = getHistory()
        history[String(meta.id)] = {
            highestPostNumber: meta.highestPostNumber,
            postsCount: meta.postsCount,
            title: meta.title,
            url: location.href,
            readAt: Date.now()
        }
        saveHistory(history)

        const state = getState()
        state.currentTopicId = null
        state.currentTopicUrl = ""
        state.readInSession = toNumber(state.readInSession, 0, 0) + 1
        state.lastReadAt = Date.now()
        delete state.failures[String(meta.id)]
        saveState(state)
    }

    function recordTopicFailure(topicId, error) {
        if (!topicId) return 0

        const state = getState()
        const key = String(topicId)
        const current = state.failures[key] || { count: 0 }
        current.count = Number(current.count || 0) + 1
        current.message = error.message || String(error)
        current.at = Date.now()
        state.failures[key] = current
        state.currentTopicId = null
        state.currentTopicUrl = ""
        saveState(state)
        return current.count
    }

    async function readCurrentTopic() {
        const topicId = getTopicIdFromUrl()
        if (!topicId) {
            throw new Error("当前页面不是帖子页")
        }

        await waitForWorkHours("阅读当前帖前")
        await waitForTopicDom()

        let meta
        try {
            meta = await fetchCurrentTopicMeta(topicId)
        } catch (error) {
            const total = parseTimelineTotal() || getLoadedPostCount() || 1
            meta = {
                id: String(topicId),
                title: document.title || `Topic ${topicId}`,
                highestPostNumber: total,
                postsCount: total
            }
            console.warn(`${SCRIPT_NAME}: 使用页面信息作为帖子元数据`, error)
        }

        if (isTopicReadInHistory(meta.id, meta.highestPostNumber)) {
            updateStatus(`跳过已读 ${shortText(meta.title)}`, "info")
            return
        }

        const config = getConfig()
        const targetReadMs = getTargetReadMs(meta, config)
        const maxActiveReadMs = targetReadMs + Math.max(60000, config.maxTopicReadMs)
        const startedAt = Date.now()
        let pausedMs = 0
        const getActiveElapsedMs = () => Math.max(0, Date.now() - startedAt - pausedMs)
        const timingReporter = createTimingReporter(meta, config)
        let timingSynced = timingReporter.hasSynced()
        let timingSyncDisabled = false

        async function syncReadProgress(forceComplete = false) {
            if (!config.reportTimings || timingSyncDisabled) {
                return
            }

            const targetPostNumber = forceComplete
                ? Math.max(1, meta.highestPostNumber || meta.postsCount || 1)
                : getReadThroughPostNumber(meta)

            try {
                timingSynced = await timingReporter.reportThrough(targetPostNumber) || timingSynced
            } catch (error) {
                timingSyncDisabled = true
                timingReporter.disable()
                console.warn(`${SCRIPT_NAME}: 阅读进度同步失败，继续滚动阅读`, error)
                updateStatus("阅读进度同步失败，继续滚动", "warning")
            }
        }

        updateStatus(`阅读 ${shortText(meta.title)} (${meta.postsCount}楼)`, "running")
        window.scrollTo({ top: 0, behavior: "auto" })
        await waitOrStop(randomInt(800, 1800))
        pausedMs += await waitForWorkHours("阅读中")
        pausedMs += await maybeTakeRest("阅读中")
        await syncReadProgress()

        let stableBottomCount = 0
        let lastHeight = 0

        while (getActiveElapsedMs() < maxActiveReadMs) {
            ensureActive()
            const workWaitedMs = await waitForWorkHours("阅读中")
            pausedMs += workWaitedMs
            if (workWaitedMs > 0) continue

            const elapsedMs = getActiveElapsedMs()
            const enoughTime = elapsedMs >= targetReadMs
            const atBottom = isNearBottom()
            const currentHeight = document.documentElement.scrollHeight

            updateStatus(`阅读 ${shortText(meta.title)} ${getScrollPercent()}%`, "running")
            const restedMs = await maybeTakeRest("阅读中")
            pausedMs += restedMs
            if (restedMs > 0) continue

            if (atBottom && enoughTime) {
                await syncReadProgress(true)
                stableBottomCount = currentHeight === lastHeight ? stableBottomCount + 1 : 0
                if (stableBottomCount >= 2) break
            } else {
                stableBottomCount = 0
                if (!atBottom) {
                    scrollOneStep(config, elapsedMs, targetReadMs)
                }
            }

            lastHeight = currentHeight
            await waitOrStop(randomInt(config.minScrollDelayMs, config.maxScrollDelayMs))
            pausedMs += await waitForWorkHours("阅读中")
            await syncReadProgress()
            pausedMs += await maybeTakeRest("阅读中")
        }

        let reachedBottom = isNearBottom()
        if (!reachedBottom) {
            window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" })
            await waitOrStop(randomInt(1000, 2200))
            reachedBottom = isNearBottom()
        }

        pausedMs += await waitForWorkHours("同步楼层前")
        await syncReadProgress(reachedBottom)

        if (!reachedBottom && !timingSynced) {
            throw new Error("未能确认已阅读到帖子底部")
        }

        markTopicRead(meta)
        updateStatus(`完成 ${shortText(meta.title)}`, "success")
    }

    async function runController() {
        if (controllerRunning) return

        const config = getConfig()
        const state = getState()
        if (!shouldReadCurrentPage(config)) {
            updateStatus("自动阅读已关闭", "info")
            return
        }

        if (!state.running) {
            state.running = true
            saveState(state)
        }

        controllerRunning = true
        clearRetryTimer()

        try {
            ensureActive()
            await waitForWorkHours("开始前")

            if (isTopicPage()) {
                await readCurrentTopic()

                const latestState = getState()
                const latestConfig = getConfig()
                if (!latestConfig.autoReadEnabled) {
                    stopRunner()
                    updateStatus("当前帖阅读完成", "success")
                    return
                }

                if (latestConfig.maxTopicsPerRun > 0 && latestState.readInSession >= latestConfig.maxTopicsPerRun) {
                    updateStatus(`达到本轮上限 ${latestConfig.maxTopicsPerRun}，已停止`, "success")
                    stopAutoRead()
                    return
                }

                await waitForWorkHours("切换帖子前")
                await maybeTakeRest("切换帖子前")
                await waitOrStop(randomInt(latestConfig.minTopicGapMs, latestConfig.maxTopicGapMs))
                await openNextTopicOrIdle()
            } else {
                await waitForWorkHours("打开帖子前")
                await maybeTakeRest("打开帖子前")
                await openNextTopicOrIdle()
            }
        } catch (error) {
            if (error.message === STOPPED_ERROR) {
                updateStatus("自动阅读已停止", "info")
                return
            }

            console.error(`${SCRIPT_NAME}: 执行失败`, error)
            updateStatus(`执行失败: ${error.message}`, "error")

            const topicId = getTopicIdFromUrl()
            const latestConfig = getConfig()
            const failures = recordTopicFailure(topicId, error)
            if (!latestConfig.autoReadEnabled) {
                stopRunner()
                return
            }

            if (topicId && failures >= latestConfig.maxTopicFailures && isAutoReadActive()) {
                updateStatus(`跳过失败帖子 ${topicId}`, "warning")
                await waitForWorkHours("切换帖子前")
                await maybeTakeRest("切换帖子前")
                await waitOrStop(randomInt(latestConfig.minTopicGapMs, latestConfig.maxTopicGapMs))
                await openNextTopicOrIdle()
                return
            }

            if (isAutoReadActive()) {
                retryTimer = setTimeout(runController, 30000)
            }
        } finally {
            controllerRunning = false
        }
    }

    function setupRouteListener() {
        if (routeListenerReady) return
        routeListenerReady = true

        const onRouteChange = () => {
            if (location.href === lastUrl) return
            lastUrl = location.href
            setTimeout(() => {
                statusLabel = createStatusLabel()
                if (shouldReadCurrentPage(getConfig())) {
                    runController()
                }
            }, 800)
        }

        const originalPushState = history.pushState
        history.pushState = function () {
            originalPushState.apply(history, arguments)
            onRouteChange()
        }

        const originalReplaceState = history.replaceState
        history.replaceState = function () {
            originalReplaceState.apply(history, arguments)
            onRouteChange()
        }

        window.addEventListener("popstate", onRouteChange)
        setInterval(onRouteChange, 1500)
    }

    function init() {
        statusLabel = createStatusLabel()
        setupRouteListener()

        const config = getConfig()
        const state = getState()
        if (config.autoReadEnabled || (config.readCurrentOnOpen && isTopicPage())) {
            if (!state.running) {
                state.running = true
                saveState(state)
            }
            ensureRestScheduled(config)
            updateStatus(config.autoReadEnabled ? "自动阅读运行中" : "当前帖自动阅读运行中", "running")
            setTimeout(runController, 1200)
        } else if (config.readCurrentOnOpen) {
            stopRunner()
            updateStatus("当前帖自动阅读待命", "info")
        } else {
            updateStatus("自动阅读已关闭", "info")
        }
    }

    GM_registerMenuCommand("开启 NodeLoc 自动阅读", () => startAutoRead(true))
    GM_registerMenuCommand("开启打开帖子自动阅读", startCurrentTopicRead)
    GM_registerMenuCommand("停止 NodeLoc 自动阅读", stopAutoRead)
    GM_registerMenuCommand("NodeLoc 自动阅读设置", showSettingsUI)
    GM_registerMenuCommand("清空 NodeLoc 阅读进度", resetProgress)

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init)
    } else {
        init()
    }
})()
