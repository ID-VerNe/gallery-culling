/**
 * FR-10 App 集成：选片集的打开 / 保存入口真的接在应用上。
 *
 * 单元测试证明了转换层与 hook 的分支；这一层证明**它们真的接在一起**：
 * 点「选片集」能开弹窗、打开后宫格真的换了、顶栏真的标出「来自选片集」、
 * 选片集视图里改排序**不会**按旧目录重扫（那会把整本选片集冲掉）、
 * 扫描之后这个身份真的撤掉了。
 */
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { open as openDialog, save as saveDialog } from '@tauri-apps/plugin-dialog';
import App from './App';
import { invokeCalls, invokeCount, mockInvokeCommand } from './test/setup';
import { makeGroup } from './test/factories';
import { makeSettings } from './test/settingsFactory';
import type { AlbumOpenResult, FolderScanResult, ToneState } from './types';
import { DEFAULT_TONE } from './utils/autoTone';

const openMock = vi.mocked(openDialog);
const saveMock = vi.mocked(saveDialog);
/** AlbumDialog / TonalAdjuster / ConfirmDialog 均通过 React.lazy 加载，CI 并发 vmForks 下首次动态导入可能超过默认 1000ms。 */
const LAZY_TIMEOUT = { timeout: 5000 };

const scanResult: FolderScanResult = {
  groups: [makeGroup('IMG_0001')],
  totalCount: 1,
  jpgFolder: 'D:/shoot/JPG',
  rawFolder: '',
};

const albumResult: AlbumOpenResult = {
  path: 'D:/shoot/pick.galleryalbum',
  entries: [
    {
      source: 'raw/DSC04339.ARW',
      path: 'D:/shoot/raw/DSC04339.ARW',
      exists: true,
      isRaw: true,
      size: 2048,
      mtime: 100,
      jpgPath: 'D:/shoot/jpg/DSC04339.JPG',
      jpgExists: true,
      jpgSize: 1024,
      jpgMtime: 99,
      hasXmp: true,
      retouched: false,
      tone: null,
      rating: 3,
      flag: 'pick',
      label: '',
    },
  ],
  missing: 0,
};

const toneState: ToneState = {
  tone: { ...DEFAULT_TONE },
  xmpTone: { ...DEFAULT_TONE },
  lumenTone: null,
  divergent: false,
  lumenAvailable: false,
};

function mockStartup() {
  mockInvokeCommand('get_settings_cmd', makeSettings());
  mockInvokeCommand('save_settings_cmd', true);
  mockInvokeCommand('save_session_cmd', true);
  mockInvokeCommand('scan_folders_cmd', scanResult);
  mockInvokeCommand('load_session_cmd', null);
  mockInvokeCommand('get_thumbnail_cmd', 'D:/cache/thumb.jpg');
  mockInvokeCommand('get_tone_state_cmd', toneState);
  mockInvokeCommand('refresh_from_xmp_cmd', {
    checked: 0,
    unchanged: 0,
    baselined: 0,
    adopted: [],
    conflicts: [],
    failed: [],
  });
  mockInvokeCommand('open_album_cmd', albumResult);
  mockInvokeCommand('save_album_cmd', { path: 'D:/shoot/pick.galleryalbum', saved: 1 });
}

async function openAlbum(path = 'D:/shoot/pick.galleryalbum') {
  render(<App />);
  // 等设置回填完成（扫描按钮可用 = settings 已到）
  const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
  await waitFor(() => expect(scanBtn).toBeEnabled());

  fireEvent.click(screen.getByRole('button', { name: '选片集' }));
  openMock.mockResolvedValueOnce(path);
  fireEvent.click(await screen.findByRole('button', { name: '打开选片集' }, LAZY_TIMEOUT));
}

describe('App —— 选片集', () => {
  it('打开后集合换成选片集里的照片，顶栏标出来源', async () => {
    mockStartup();
    await openAlbum();

    // 宫格出现选片集里的那张（DSC04339），而不是扫描结果里的 IMG_0001。
    // 同一张会在宫格、底栏、视口各出现一次，所以用 findAll。
    expect((await screen.findAllByText('DSC04339')).length).toBeGreaterThan(0);
    expect(screen.queryAllByText('IMG_0001')).toHaveLength(0);
    expect(screen.getByText('选片集 pick.galleryalbum')).toBeInTheDocument();
  });

  // issue #122：后端经 Tauri 文件对话框回原生 Windows 路径（反斜杠是常态），
  // 顶栏芯片必须只显示文件名。整串 `D:\shoot\album.galleryalbum` 露出就是
  // 旧 baseNameOfPath 只切正斜杠的 bug 签名——正斜杠用例下它与 fileNameOf
  // 等价、永远不会红，所以这条反斜杠×顶栏组合是唯一的红网。
  it('顶栏选集名对 Windows 反斜杠路径只显示文件名，不露整串路径（issue #122）', async () => {
    mockStartup();
    const winPath = 'D:\\shoot\\album.galleryalbum';
    mockInvokeCommand('open_album_cmd', { ...albumResult, path: winPath });
    await openAlbum(winPath);

    // 芯片是 fileNameOf 口径：只有文件名
    expect(await screen.findByText('选片集 album.galleryalbum')).toBeInTheDocument();
    // 反斜杠整串路径不得出现在任何渲染文本里
    expect(screen.queryByText(/D:\\shoot/)).not.toBeInTheDocument();
  });

  it('选片集视图里改排序是本地排序，**不会**按旧目录重扫', async () => {
    mockStartup();
    await openAlbum();
    await screen.findAllByText('DSC04339');

    const scansBefore = invokeCount('scan_folders_cmd');
    fireEvent.change(screen.getByLabelText('照片排序方式'), { target: { value: 'filename' } });
    // 给可能（错误地）发起的扫描一点时间
    await new Promise((r) => setTimeout(r, 50));

    expect(invokeCount('scan_folders_cmd')).toBe(scansBefore);
    // 排序确实生效了（排序 select 的值变了）
    expect(screen.getByLabelText('照片排序方式')).toHaveValue('filename');
  });

  it('扫描之后选片集身份被撤掉（顶栏不再声称来自选片集）', async () => {
    mockStartup();
    await openAlbum();
    await screen.findByText('选片集 pick.galleryalbum');

    fireEvent.click(screen.getByRole('button', { name: '扫描照片目录' }));
    await waitFor(() =>
      expect(screen.queryByText('选片集 pick.galleryalbum')).not.toBeInTheDocument(),
    );
    // 扫描结果回来了
    expect((await screen.findAllByText('IMG_0001')).length).toBeGreaterThan(0);
  });

  it('打开选片集发出的是 open_album_cmd，路径就是对话框选中的那个', async () => {
    mockStartup();
    await openAlbum();
    await screen.findAllByText('DSC04339');
    const calls = invokeCalls('open_album_cmd');
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toMatchObject({ path: 'D:/shoot/pick.galleryalbum' });
  });

  it('有人缺相机参数时，EXIF 查询说出缺几张（而不是安静地漏掉）', async () => {
    mockStartup();
    const base = albumResult.entries[0];
    mockInvokeCommand('open_album_cmd', {
      ...albumResult,
      entries: [
        { ...base, exif: { iso: '800' } },
        {
          ...base,
          source: 'raw/DSC2.ARW',
          path: 'D:/shoot/raw/DSC2.ARW',
          jpgPath: 'D:/shoot/jpg/DSC2.JPG',
          exif: { iso: '800' },
        },
        // 缺配对 JPG，主路径也读不出 → 没有相机参数的那一张
        {
          ...base,
          source: 'raw/DSC3.ARW',
          path: 'D:/shoot/raw/DSC3.ARW',
          jpgPath: null,
          jpgExists: false,
          exif: null,
        },
      ],
    });
    await openAlbum();
    await screen.findAllByText('DSC04339');

    // 弹窗开着时 `isDialogOpen` 会拦掉所有单键快捷键，先关掉再按 Ctrl+F。
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));

    // issue #61：右手 `/` 已删除，打开宫格搜索只剩左手 `Ctrl/Cmd+F`
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.change(await screen.findByLabelText('按查询条件筛选照片'), {
      target: { value: 'iso:800' },
    });

    expect(await screen.findByText(/1 张没有相机参数/)).toBeTruthy();
  });

  it('打开选片集按当前排序键与方向排序，并重置旧筛选与宫格搜索', async () => {
    mockStartup();
    const base = albumResult.entries[0];
    mockInvokeCommand('open_album_cmd', {
      ...albumResult,
      entries: [
        { ...base, source: 'raw/B.ARW', path: 'D:/shoot/raw/B.ARW', jpgPath: 'D:/shoot/jpg/B.JPG', rating: 1, flag: 'none' },
        { ...base, source: 'raw/A.ARW', path: 'D:/shoot/raw/A.ARW', jpgPath: 'D:/shoot/jpg/A.JPG', rating: 5, flag: 'none' },
      ],
    });

    render(<App />);
    const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
    await waitFor(() => expect(scanBtn).toBeEnabled());

    // 先切排序为星级（默认降序 5 → 0），并设置筛选为仅已保留 + 宫格搜索
    fireEvent.change(screen.getByLabelText('照片排序方式'), { target: { value: 'rating' } });
    fireEvent.click(screen.getByRole('button', { name: '切换筛选栏' }));
    const filterBar = screen.getByTestId('library-filter-bar');
    fireEvent.click(within(filterBar).getByRole('button', { name: /保留 \(Pick\)/ }));
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.change(await screen.findByLabelText('按查询条件筛选照片'), {
      target: { value: 'NO_MATCH' },
    });

    // 打开选片集
    fireEvent.click(screen.getByRole('button', { name: '选片集' }));
    openMock.mockResolvedValueOnce('D:/shoot/pick.galleryalbum');
    fireEvent.click(await screen.findByRole('button', { name: '打开选片集' }, LAZY_TIMEOUT));

    // 筛选已重置为全部、搜索已清空关闭、结果按星级降序排（A 5★ 在前，B 1★ 在后）
    await waitFor(() => expect(screen.queryByTestId('filter-active-count')).toBeNull());
    expect(screen.queryByLabelText('按查询条件筛选照片')).toBeNull();
    const listbox = await screen.findByRole('listbox');
    const options = await within(listbox).findAllByRole('option');
    expect(options.map((el) => el.getAttribute('aria-label'))).toEqual([
      expect.stringContaining('A'),
      expect.stringContaining('B'),
    ]);
  });

  it('宫格搜索收窄后保存选片集只导出当前可见照片，且默认路径优先使用当前选片集路径', async () => {
    mockStartup();
    const base = albumResult.entries[0];
    mockInvokeCommand('open_album_cmd', {
      ...albumResult,
      path: 'D:/shoot/active.galleryalbum',
      entries: [
        { ...base, source: 'raw/ALPHA.ARW', path: 'D:/shoot/raw/ALPHA.ARW', jpgPath: 'D:/shoot/jpg/ALPHA.JPG' },
        { ...base, source: 'raw/BETA.ARW', path: 'D:/shoot/raw/BETA.ARW', jpgPath: 'D:/shoot/jpg/BETA.JPG' },
      ],
    });
    await openAlbum('D:/shoot/active.galleryalbum');
    await screen.findAllByText('ALPHA');

    // 关掉选片集弹窗，用宫格搜索收窄为仅 BETA
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    fireEvent.change(await screen.findByLabelText('按查询条件筛选照片'), {
      target: { value: 'BETA' },
    });
    await waitFor(() => expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(1));

    // 重新打开选片集弹窗：应显示当前可见 1 张，保存时只写 BETA 且默认路径是 active.galleryalbum
    fireEvent.click(screen.getByRole('button', { name: '选片集' }));
    const saveBtn = await screen.findByRole('button', { name: /存为选片集，共 1 张/ }, LAZY_TIMEOUT);
    expect(saveBtn).toHaveTextContent('存为选片集（当前可见 1 张）');

    saveMock.mockResolvedValueOnce('D:/shoot/active.galleryalbum');
    fireEvent.click(saveBtn);

    await waitFor(() => expect(invokeCalls('save_album_cmd')).toHaveLength(1));
    expect(saveMock).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: 'D:/shoot/active.galleryalbum' }),
    );
    const savedItems = invokeCalls('save_album_cmd')[0].args?.items as Array<{ path: string }>;
    expect(savedItems.map((i) => i.path)).toEqual(['D:/shoot/raw/BETA.ARW']);
  });

  it('有未保存调色时打开选片集先触发 guardToneLeave，取消则保留原照片与未保存编辑', async () => {
    mockStartup();
    mockInvokeCommand('get_settings_cmd', makeSettings({ toneAutoSave: false }));
    render(<App />);
    const scanBtn = await screen.findByRole('button', { name: '扫描照片目录' });
    await waitFor(() => expect(scanBtn).toBeEnabled());

    // 先扫描目录，打开调色面板并拖动曝光制造未保存编辑
    fireEvent.click(scanBtn);
    await screen.findAllByText('IMG_0001');
    const toneBtn = screen.getByRole('button', { name: '调色面板' });
    await waitFor(() => expect(toneBtn).toBeEnabled());
    fireEvent.click(toneBtn);
    const exposureSlider = await screen.findByRole('slider', { name: /曝光/ }, LAZY_TIMEOUT);
    fireEvent.change(exposureSlider, { target: { value: '1.5' } });

    // 点选片集 → 打开选片集：必须先弹未保存调色确认，不直接调 openDialog
    fireEvent.click(screen.getByRole('button', { name: '选片集' }));
    fireEvent.click(await screen.findByRole('button', { name: '打开选片集' }, LAZY_TIMEOUT));

    expect(await screen.findByText('调色改动尚未保存', {}, LAZY_TIMEOUT)).toBeInTheDocument();
    expect(invokeCount('open_album_cmd')).toBe(0);

    // 取消确认：保留当前照片 IMG_0001，未打开选片集
    fireEvent.click(screen.getByRole('button', { name: '继续编辑' }));
    expect(screen.queryAllByText('IMG_0001').length).toBeGreaterThan(0);
    expect(invokeCount('open_album_cmd')).toBe(0);
  });

  it('点击顶栏选片集胶囊的退出按钮可退出选片集并回到目录或空态', async () => {
    mockStartup();
    await openAlbum();
    await screen.findByText('选片集 pick.galleryalbum');
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));

    // 有 jpgFolder 时点击退出：清除选片集胶囊并重新扫描目录
    const scansBefore = invokeCount('scan_folders_cmd');
    fireEvent.click(screen.getByRole('button', { name: '退出选片集' }));
    await waitFor(() =>
      expect(screen.queryByText('选片集 pick.galleryalbum')).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(invokeCount('scan_folders_cmd')).toBe(scansBefore + 1));
    expect((await screen.findAllByText('IMG_0001')).length).toBeGreaterThan(0);
  });

  it('未设置目录时点击退出选片集清空集合回到未加载空态', async () => {
    mockStartup();
    mockInvokeCommand('get_settings_cmd', makeSettings({ defaultJpgFolder: '', defaultRawFolder: '' }));
    render(<App />);
    const albumBtn = await screen.findByRole('button', { name: '选片集' });
    fireEvent.click(albumBtn);
    openMock.mockResolvedValueOnce('D:/shoot/pick.galleryalbum');
    fireEvent.click(await screen.findByRole('button', { name: '打开选片集' }, LAZY_TIMEOUT));
    await screen.findByText('选片集 pick.galleryalbum');
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));

    fireEvent.click(screen.getByRole('button', { name: '退出选片集' }));
    await waitFor(() =>
      expect(screen.queryByText('选片集 pick.galleryalbum')).not.toBeInTheDocument(),
    );
    expect(screen.queryAllByText('DSC04339')).toHaveLength(0);
    expect(screen.getAllByText('未加载照片').length).toBeGreaterThan(0);
  });
});
