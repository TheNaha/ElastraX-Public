import { FlowHandler, type FlowProcessor } from '../core/FlowHandler';
import { logger } from '../utils/logger';

const log = logger.child({ module: 'FlowRegistry' });
let registration: Promise<void> | null = null;

export async function registerFlows(): Promise<void> {
  if (registration) return registration;
  registration = (async () => {
    const failures: string[] = [];
    const registerOne = (flowName: string, processor: unknown): void => {
      try {
        FlowHandler.register(flowName, processor as FlowProcessor);
      } catch (error: unknown) {
        // One broken export must not silently unregister every other flow: the
        // failure is loud, the siblings still register, and the caller still
        // sees the error so boot can fail instead of running flows-less.
        failures.push(flowName);
        log.error({ flowName, err: error }, 'Flow processor registration failed');
      }
    };
    const { mediaConnectFlowProcessor } = await import('../tools/MediaBindTool');
    registerOne('media_connect', mediaConnectFlowProcessor);
    const { menfessConfirmFlowProcessor } = await import('../tools/MenfessTool');
    registerOne('menfess_confirm', menfessConfirmFlowProcessor);
    const { pdfImgCollectFlowProcessor, pdfMergeCollectFlowProcessor } = await import('../tools/PDFTool');
    registerOne('pdf_img_collect', pdfImgCollectFlowProcessor);
    registerOne('pdf_merge_collect', pdfMergeCollectFlowProcessor);
    if (failures.length > 0) throw new Error(`Flow processor registration failed for: ${failures.join(', ')}`);
    log.info('Flow processors registered');
  })().catch((error: unknown) => {
    registration = null;
    log.error({ err: error }, 'Failed to register flow processors');
    throw error;
  });
  return registration;
}

export async function safeRegisterFlows(): Promise<void> {
  try {
    await registerFlows();
  } catch (err) {
    log.warn({ err }, 'Flow registration failed; interactive flows unavailable');
    return;
  }
}
