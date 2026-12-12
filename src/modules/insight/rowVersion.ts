/**
 * 状态行版本溯源（V1-M4）。
 *
 * 为什么不用 JavaScript `Date`：`Date` 只有毫秒精度，会把 `2026-12-11 18:51:18.088416`
 * 截成 `.088`；两次重算只差微秒时，两边就会算出同一个版本号，溯源失效。
 * 因此这里**纯字符串解析**，保留到微秒，并按 Asia/Shanghai 输出。
 *
 * 输出格式与 agent-py 的 `state_daily_row:D@spec#computed_at` 对齐：
 * - 带 `+08:00` 偏移；
 * - 微秒非零时保留 6 位，为零则省略小数部分（与 Python `datetime.isoformat()` 一致）。
 */

const PG_TIME =
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)?$/;

interface ParsedTime {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
    micros: number;
    offsetMinutes: number;
}

function parseOffset(raw: string | undefined): number | null {
    if (raw === undefined || raw === '') return 0; // 无偏移按 UTC 处理（PG 会带偏移，这里只是兜底）
    if (raw === 'Z') return 0;
    const matched = /^([+-])(\d{2})(?::?(\d{2}))?$/.exec(raw);
    if (matched === null) return null;
    const sign = matched[1] === '-' ? -1 : 1;
    const hours = Number(matched[2]);
    const minutes = matched[3] === undefined ? 0 : Number(matched[3]);
    return sign * (hours * 60 + minutes);
}

function parsePgTime(value: string): ParsedTime | null {
    const matched = PG_TIME.exec(value.trim());
    if (matched === null) return null;
    const offsetMinutes = parseOffset(matched[8]);
    if (offsetMinutes === null) return null;
    const fraction = matched[7] ?? '';
    return {
        year: Number(matched[1]),
        month: Number(matched[2]),
        day: Number(matched[3]),
        hour: Number(matched[4]),
        minute: Number(matched[5]),
        second: Number(matched[6]),
        // 右侧补零到 6 位：.1 → 100000 微秒
        micros: fraction === '' ? 0 : Number(fraction.padEnd(6, '0')),
        offsetMinutes,
    };
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 公历日 → 纪元日（1970-01-01 起的天数），纯整数。 */
function daysFromCivil(year: number, month: number, day: number): number {
    const y = year - (month <= 2 ? 1 : 0);
    const era = Math.floor(y / 400);
    const yoe = y - era * 400;
    const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146097 + doe - 719468;
}

/** 纪元日 → 公历日，纯整数。 */
function civilFromDays(days: number): [number, number, number] {
    const z = days + 719468;
    const era = Math.floor(z / 146097);
    const doe = z - era * 146097;
    const yoe = Math.floor(
        (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
    );
    const y = yoe + era * 400;
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    const mp = Math.floor((5 * doy + 2) / 153);
    const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
    const m = mp + (mp < 10 ? 3 : -9);
    return [y + (m <= 2 ? 1 : 0), m, d];
}

/** PG timestamptz 文本 → `YYYY-MM-DDTHH:MM:SS[.ffffff]+08:00`（Asia/Shanghai，保微秒）。 */
export function formatShanghaiTime(value: string | null | undefined): string | null {
    if (value === null || value === undefined || value === '') return null;
    const parsed = parsePgTime(value);
    if (parsed === null) return null;

    // 纯整数运算：公历日 ↔ 纪元日（Hinnant 算法），分钟级加减，不经过 Date。
    const totalMinutes =
        daysFromCivil(parsed.year, parsed.month, parsed.day) * 1440 +
        parsed.hour * 60 +
        parsed.minute -
        parsed.offsetMinutes +
        480;
    const dayNumber = Math.floor(totalMinutes / 1440);
    const minuteOfDay = ((totalMinutes % 1440) + 1440) % 1440;
    const [year, month, day] = civilFromDays(dayNumber);
    const datePart = `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
    const timePart = `${pad2(Math.floor(minuteOfDay / 60))}:${pad2(minuteOfDay % 60)}:${pad2(parsed.second)}`;
    const microPart = parsed.micros === 0 ? '' : `.${String(parsed.micros).padStart(6, '0')}`;
    return `${datePart}T${timePart}${microPart}+08:00`;
}

/** 行版本：`state_daily_row:D@spec#computed_at`（与 agent-py 完全同构）。 */
export function buildRowVersionId(args: {
    tradeDate: string;
    specVersion: string;
    computedAt: string | null | undefined;
}): string | null {
    const stamp = formatShanghaiTime(args.computedAt);
    if (stamp === null) return null;
    return `state_daily_row:${args.tradeDate}@${args.specVersion}#${stamp}`;
}
