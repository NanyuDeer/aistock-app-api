#!/usr/bin/env node
/**
 * QuantForge Phase 1B — 真实环境只读探活/验收脚本（可选，手工运行）
 *
 * 用法：
 *   AISTOCK_BASE_URL=https://<internal-host> \
 *   AISTOCK_INTERNAL_TOKEN=<token> \
 *   node quantforge-handoff/tests/quantforge-live-acceptance.mjs
 *
 * 约束：
 * - 只发 GET，不写任何数据。
 * - 绝不打印 token；输出只包含 HTTP 状态、错误码与脱敏字段摘要。
 * - 目标环境当前未部署时，预期看到 404（带 token）或 403（不带 token）。
 */
const baseUrl = process.env.AISTOCK_BASE_URL
const token = process.env.AISTOCK_INTERNAL_TOKEN
if (!baseUrl || !token) {
    console.error('缺少 AISTOCK_BASE_URL 或 AISTOCK_INTERNAL_TOKEN 环境变量')
    process.exit(2)
}

const checks = [
    '/internal/quantforge/v1/calendar?exchange=SSE&year=2026',
    '/internal/quantforge/v1/daily?exchange=SSE&date=2026-12-14&symbols=600519.SH&benchmark=000300.SH',
]

async function probe(path) {
    const url = new URL(path, baseUrl)
    try {
        const res = await fetch(url, {
            method: 'GET',
            headers: { 'X-Internal-Token': token },
            redirect: 'error',
            signal: AbortSignal.timeout(30000),
        })
        const text = await res.text()
        let summary
        try {
            const body = JSON.parse(text)
            if (res.status === 200 && body && body.data) {
                const d = body.data
                summary = {
                    code: body.code,
                    source: d.source,
                    sourceVersion: d.sourceVersion,
                    availableThrough: d.availableThrough,
                    exchange: d.exchange,
                    date: d.date,
                    year: d.year,
                    sessionsCount: Array.isArray(d.sessions) ? d.sessions.length : undefined,
                    missingSymbols: d.missingSymbols,
                    benchmarkCount: Array.isArray(d.benchmarkBars) ? d.benchmarkBars.length : undefined,
                    tradingDaysCount: Array.isArray(d.tradingDays) ? d.tradingDays.length : undefined,
                }
            } else {
                summary = { code: body?.code, error: body?.error, message: body?.message }
            }
        } catch {
            summary = { unparsableBodyLength: text.length }
        }
        let leakFree = !text.includes(token)
        if (token.length >= 6) leakFree = leakFree && !text.includes(token.slice(0, 6))
        console.log(JSON.stringify({ path, status: res.status, summary, tokenLeak: !leakFree }))
        return res.status
    } catch (err) {
        console.log(JSON.stringify({ path, error: err?.name || 'network_error' }))
        return 0
    }
}

for (const path of checks) {
    await probe(path)
}
