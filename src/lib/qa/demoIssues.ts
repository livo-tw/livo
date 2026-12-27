import { IS_DEMO_PRO } from '@/lib/demoMode';
import { createDemoQaBoard } from './demoSeed';
import type { QaDetail } from './domain';

/** Demo data never leaves this tab or enters the real task tables. */
export const demoIssues = IS_DEMO_PRO ? createDemoQaBoard() : new Map<string, QaDetail>();
