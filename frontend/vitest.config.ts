import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config';

export default mergeConfig(viteConfig, defineConfig({
  test: {
    maxWorkers: 2,
    minWorkers: 2,
    css: { include: [/UserDetailsDialog\.css\?raw$/, /DateTimeRangePicker\.css\?raw$/, /HistoryWorkspace\.css\?raw$/, /TeamsWorkspace\.css\?raw$/, /TeamTicketViewer\.css\?raw$/, /AdminRegisters\.css\?raw$/] },
    environmentMatchGlobs: [['src/notification-alerts.test.tsx', 'jsdom'], ['src/NotificationSettings.test.tsx', 'jsdom'], ['src/ComposerFormatting.test.tsx', 'jsdom'], ['src/MessageMarkdown.test.tsx', 'jsdom'], ['src/Admin*.test.tsx', 'jsdom'], ['src/sla-history.test.tsx', 'jsdom'], ['src/DateTimeRangePicker.test.tsx', 'jsdom'], ['src/TicketId.test.tsx', 'jsdom'], ['src/KnowledgeBase*.test.tsx', 'jsdom'], ['src/Rating*.test.tsx', 'jsdom'], ['src/History*.test.tsx', 'jsdom'], ['src/UserDetails*.test.tsx', 'jsdom'], ['src/UserInteraction*.test.tsx', 'jsdom'], ['src/Teams*.test.tsx', 'jsdom'], ['src/TeamTicketViewer.test.tsx', 'jsdom']],
  },
}));
