// 027 的宽松标题规则可能把核心/整体、官方/民间、上下限合并。台账只接受核验过的序列。
export const MACRO_SERIES = [
    ['CN111275', 'CN_CPI_YOY', '中国 CPI 同比', /^CPI同比$/],
    ['CN111291', 'CN_PPI_YOY', '中国 PPI 同比', /^PPI同比$/],
    ['CN151359', 'CN_PMI_MFG', '中国官方制造业 PMI', /^官方制造业PMI$/],
    ['US111017', 'US_CPI_YOY', '美国 CPI 同比', /^CPI同比$/],
    ['US111018', 'US_CORE_CPI_YOY', '美国核心 CPI 同比', /^核心CPI同比$/],
    ['US111042', 'US_PPI_YOY', '美国 PPI 同比', /^PPI同比$/],
    ['US121058', 'US_NFP', '美国非农就业变动', /^非农就业人口变动/],
    ['US121065', 'US_ADP', '美国 ADP 就业变动', /^ADP就业人数变动/],
    ['US121050', 'US_UNEMPLOYMENT', '美国失业率', /^失业率$/],
    ['US121055', 'US_JOBLESS', '美国当周初请失业金人数', /首次申请失业救济人数/],
    ['US191229', 'US_FED_RATE_UPPER', '美联储目标利率上限', /^FOMC利率决策\(上限\)$/],
    ['US191228', 'US_FED_RATE_LOWER', '美联储目标利率下限', /^FOMC利率决策\(下限\)$/],
] as const;

export const SNAPSHOT_INDICATORS = new Set<string>(MACRO_SERIES.map(([, key]) => key));

export function matchSnapshotIndicator(title: string, country: string, ticker: string): string | null {
    const name = title.replace(/^\d{1,2}月/, '');
    const prefix = country === '中国' ? 'CN' : 'US';
    return MACRO_SERIES.find(([series, , , pattern]) =>
        series.startsWith(prefix) && (!ticker || ticker === series) && pattern.test(name),
    )?.[1] ?? null;
}
