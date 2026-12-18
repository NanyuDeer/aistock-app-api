import { Router } from 'express';
import { readMacroDynamics } from '../../modules/causal/macroDynamics';
import { parseIsoInstant } from '../../modules/causal/macroSnapshotService';
import { createResponse } from '../../shared/utils/response';

export const macroRouter: Router = Router();

macroRouter.get('/expectations', async (req, res) => {
    const { cutoff, n = '3' } = req.query;
    const live = cutoff === undefined;
    const at = live ? new Date() : typeof cutoff === 'string' ? parseIsoInstant(cutoff) : null;
    if (!at || typeof n !== 'string' || !/^([2-9]|[12]\d|30)$/.test(n)) {
        return createResponse(res, 400, 'cutoff 需为带时区的 ISO 时刻，n 需为 2 至 30 的整数');
    }
    try {
        return createResponse(res, 0, '', await readMacroDynamics(at, Number(n), live));
    } catch (error) {
        console.error('[MacroSnapshot] 查询失败', error);
        return createResponse(res, 503, '宏观预期暂不可用');
    }
});
