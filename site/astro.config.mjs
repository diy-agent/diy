// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

export default defineConfig({
  site: 'https://diy-agent.github.io',
  base: '/diy',
  integrations: [
    starlight({
      title: 'diy',
      description: '本地优先的开源 AI Agent 工作台',
      locales: {
        root: { label: '简体中文', lang: 'zh-CN' },
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/diy-agent/diy',
        },
      ],
      sidebar: [
        { label: '下载', link: '/download/' },
        { label: '开源说明', link: '/license/' },
        { label: '开发文档', link: '/docs/' },
      ],
    }),
  ],
});
