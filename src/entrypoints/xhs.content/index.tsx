import { registerArchiveReader } from '@/collector/bridge-page';
import { mountCollector } from '@/collector/content';
import { loadCommon } from "@/components/common";
import type { SocialMediaCopilotUiOptions } from "@/utils/ui";

export default defineContentScript({
    matches: ["*://www.xiaohongshu.com/*"],
    cssInjectionMode: "ui",
    async main(ctx) {
        registerArchiveReader('xhs');
        // load common components
        const tasks: TaskDialogOptions[] = Object.values(import.meta.glob('./tasks/*/index.tsx', { eager: true, import: 'default' }));
        const ui: SocialMediaCopilotUiOptions[] = Object.values(import.meta.glob('./ui/*.tsx', { eager: true, import: 'default' }));
        await loadCommon(ctx, tasks, []);
        const cleanup = mountCollector('xhs');
        ctx.onInvalidated(cleanup);
    }
});