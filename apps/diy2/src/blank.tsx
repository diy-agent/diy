// blank.tsx —— 临时验证页（不入库）：只声明最小 page 模板，看壳本身是不是空白。
import { createRoot } from 'react-dom/client';
import {
    area,
    definePage,
    defineView,
    ShellFrame,
    useChrome,
    usePageWorkbench,
    Workbench,
} from '@diy-agent/workbench-shell';
import '@diy-agent/workbench-shell/theme.css';

const page = definePage({
    type: 'blank',
    title: 'Blank',
    center: area('main', { slot: 'center', title: 'Main', size: 'fr', min: 200 }),
});

const empty = defineView({
    id: 'empty',
    title: 'Empty',
    placement: { blank: { area: 'main' } },
    render: () => <div data-testid="empty" />,
});
const views = [empty];

function Blank(): React.JSX.Element {
    const [chrome, setChrome] = useChrome();
    const api = usePageWorkbench(page, views, () => empty);
    return (
        <ShellFrame>
            <Workbench
                api={api}
                views={views}
                navRail={<div style={{ width: 56 }} />}
                global={[]}
                chrome={chrome}
                onChromeChange={setChrome}
            />
        </ShellFrame>
    );
}

createRoot(document.getElementById('root')!).render(<Blank />);
