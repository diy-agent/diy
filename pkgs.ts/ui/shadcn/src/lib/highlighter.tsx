// 代码高亮：shiki（core + 按需语言 + JS 正则引擎），一次加载、逐行增量 tokenize。
//
// 照抄 shadcn 官方 registry 的 `registry/bases/base/lib/highlighter.tsx`
// （<upstream>/shadcn-ui/ui/apps/v4/registry/bases/base/lib/highlighter.tsx），
// 只把 import 路径改成本包（官方那份在 shadcn 仓里，我们不改它的行为）。
//
// 为什么用 shiki 而不是 highlight.js：官方 code-block 组件的行模型（CodeBlockLine）要的是
// 「每行一个 React 节点」，而 shiki 的 codeToTokens 正好给 token 级数据 + 双主题（light/dark）；
// highlight.js 只能吐一整段 HTML 字符串，塞不进行组件（之前在 Markdown.tsx 里自绘 <pre> 就是这么来的）。

import * as React from 'react';
import { createHighlighterCore, type GrammarState, type HighlighterCore } from 'shiki/core';
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript';

// Add the languages you need. Each one loads the first time it is used.
const languages = {
    bash: () => import('shiki/langs/shellscript.mjs'),
    css: () => import('shiki/langs/css.mjs'),
    diff: () => import('shiki/langs/diff.mjs'),
    html: () => import('shiki/langs/html.mjs'),
    javascript: () => import('shiki/langs/javascript.mjs'),
    json: () => import('shiki/langs/json.mjs'),
    jsx: () => import('shiki/langs/jsx.mjs'),
    markdown: () => import('shiki/langs/markdown.mjs'),
    python: () => import('shiki/langs/python.mjs'),
    sql: () => import('shiki/langs/sql.mjs'),
    tsx: () => import('shiki/langs/tsx.mjs'),
    typescript: () => import('shiki/langs/typescript.mjs'),
    yaml: () => import('shiki/langs/yaml.mjs'),
};

const aliases: Record<string, keyof typeof languages> = {
    js: 'javascript',
    md: 'markdown',
    py: 'python',
    sh: 'bash',
    shell: 'bash',
    shellscript: 'bash',
    ts: 'typescript',
    yml: 'yaml',
    zsh: 'bash',
};

let highlighter: Promise<HighlighterCore> | undefined;

function getHighlighter() {
    highlighter ??= createHighlighterCore({
        themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
        langs: [],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
    });

    return highlighter;
}

function getLanguage(language: string) {
    const name = language.toLowerCase();

    if (name === 'ansi') {
        return name;
    }

    if (name in languages) {
        return name as keyof typeof languages;
    }

    return aliases[name] ?? null;
}

// Loads a language and returns a highlighter for it, or null for a language
// that is not listed.
export async function loadHighlighter(language: string) {
    const lang = getLanguage(language);

    if (!lang) {
        return null;
    }

    const shiki = await getHighlighter();

    if (lang !== 'ansi' && !shiki.getLoadedLanguages().includes(lang)) {
        await shiki.loadLanguage(languages[lang]);
    }

    return {
        // Returns one React node per line, and the grammar state after the last
        // line. Pass that state back to continue where the code left off.
        highlight(code: string, state?: GrammarState) {
            const tokenize = (text: string) =>
                shiki.codeToTokens(text, {
                    lang,
                    themes: { light: 'github-light', dark: 'github-dark' },
                    defaultColor: false,
                    grammarState: state,
                }).tokens;

            // ANSI has no grammar state, so each line is tokenized on its own and
            // gets the same colors whether it arrives in one piece or streams.
            const tokens = lang === 'ansi' ? code.split('\n').flatMap((line) => tokenize(line)) : tokenize(code);

            return {
                lines: tokens.map((line) =>
                    line.map((token, index) => (
                        <span
                            key={index}
                            style={token.htmlStyle as React.CSSProperties}
                            className="text-(--shiki-light) dark:text-(--shiki-dark)"
                        >
                            {token.content}
                        </span>
                    )),
                ),
                state: shiki.getLastGrammarState(tokens),
            };
        },
    };
}

// Returns one React node per line, or null for a language that is not listed.
export async function highlightCode(code: string, language: string) {
    const highlighter = await loadHighlighter(language);

    return highlighter ? highlighter.highlight(code).lines : null;
}
