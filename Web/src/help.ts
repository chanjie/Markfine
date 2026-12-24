import { t } from './localization';

type Shortcut = [string, string, string];
export const shortcutGroups: { zh: string; en: string; rows: Shortcut[] }[] = [
  { zh: '文件', en: 'File', rows: [
    ['新建文档／标签', 'New document / tab', '⌘N / ⌘T'], ['打开／保存', 'Open / Save', '⌘O / ⌘S'],
    ['导出 PDF／Word', 'Export PDF / Word', '⇧⌘E'], ['打印', 'Print', '⌘P'],
    ['关闭标签；无标签时退出', 'Close tab; quit when no tabs remain', '⌘W'], ['关闭窗口', 'Close window', '⇧⌘W'],
    ['退出（按住约半秒）', 'Quit (hold for about half a second)', '⌘Q']
  ] },
  { zh: '编辑', en: 'Edit', rows: [
    ['撤销／重做', 'Undo / Redo', '⌘Z / ⇧⌘Z'], ['剪切／复制／粘贴／全选', 'Cut / Copy / Paste / Select all', '⌘X / ⌘C / ⌘V / ⌘A'],
    ['删除整行／整段', 'Delete line / paragraph', '⇧⌘K / ⌥⇧⌘K'], ['查找（点击切换替换）', 'Find (click to switch to Replace)', '⌘F'],
    ['下一个／上一个匹配', 'Next / Previous match', '⌘G / ⇧⌘G']
  ] },
  { zh: '格式', en: 'Format', rows: [
    ['标题1–6／普通段落', 'Heading 1–6 / Paragraph', '⌘1–6 / ⌘0'], ['加粗／斜体', 'Bold / Italic', '⌘B / ⌘I'],
    ['链接／打开链接', 'Link / Open link', '@openLink'], ['行内代码／代码块', 'Inline code / Code block', '⌥⌘K / ⌥⌘C'],
    ['删除线', 'Strikethrough', '⌃⇧`'], ['引用／图片引用', 'Quote / Image', '⌥⌘Q / ⌃⌘I'],
    ['有序／无序列表', 'Ordered / Unordered list', '⌥⌘O / ⌥⌘U'], ['任务列表／表格', 'Task list / Table', '⌥⌘X / ⌥⌘T'],
    ['增加／减少缩进', 'Indent / Outdent', '⌘] / ⌘['], ['表格下个／上个单元格', 'Next / Previous table cell', 'Tab / ⇧Tab'],
    ['表格边界进入／离开', 'Enter / Leave table at boundaries', '↑ ↓ ← →'], ['表格下一行／返回正文', 'Next table row / Leave table', 'Return / Esc']
  ] },
  { zh: '显示', en: 'View', rows: [
    ['编辑／阅读模式', 'Editing / Reading mode', '⇧⌘R · Esc'], ['所见即所得／源代码', 'Live editing / Source', '⌘/'],
    ['显示／隐藏目录', 'Show / Hide outline', '⇧⌘L'], ['显示／隐藏行号', 'Show / Hide line numbers', '⇧⌘N'],
    ['放大／缩小内容', 'Zoom in / out', '⌘+ / ⌘−'], ['恢复100%缩放', 'Reset zoom to 100%', '⌥⌘0'],
    ['鼠标／触控板缩放', 'Mouse / Trackpad zoom', '@gestures']
  ] },
  { zh: '窗口与应用', en: 'Window & Application', rows: [
    ['下一／上一标签', 'Next / Previous tab', '⌃Tab / ⇧⌃Tab'], ['首选项', 'Preferences', '⌘,'],
    ['最小化／隐藏应用', 'Minimize / Hide application', '⌘M / ⌘H']
  ] },
  { zh: '阅读导航', en: 'Reading navigation', rows: [
    ['按内容滚动', 'Content-aware scrolling', '↑ / ↓'], ['横向／翻页', 'Horizontal / Page scrolling', '← / →'],
    ['翻页／首尾', 'Page / Beginning & end', 'Page Up/Down · Home/End']
  ] }
];
const guide = [
  ['安装与更新', 'Installation and updates',
    '通用安装包同时包含 Intel 和 Apple Silicon 版本，系统兼容信息见随包的 RELEASE.md。将 Markfine.app 拖入“应用程序”后打开。更新前请保存文档并退出应用，再替换应用文件。',
    'The universal package includes Intel and Apple Silicon versions. See the accompanying RELEASE.md for macOS compatibility. Drag Markfine.app to Applications and open it. Before updating, save your documents and quit Markfine, then replace the application.'],
  ['文档与保存', 'Documents and saving',
    '⌘N 新建Markdown文档，⌘O 打开文件或文件夹，⌘S 保存。已有文件保留原编码、BOM、换行和文件权限；新文档首次保存时选择名称和位置。标签上的圆点表示有未保存的修改；关闭时可选择保存、不保存或取消。',
    'Use ⌘N to create a Markdown document, ⌘O to open a file or folder, and ⌘S to save. Existing files retain their encoding, BOM, line endings and permissions. Choose a name and location for a new document. A dot on the tab marks unsaved changes. When closing, choose Save, Don’t Save, or Cancel.'],
  ['所见即所得编辑', 'Live editing',
    '标题、列表、链接和表格按相应样式显示，可直接修改文字。行首输入1–6个#并加空格创建标题；编辑标记时显示淡色前缀。手写Markdown保留输入的换行，格式命令会按需补入分隔。普通空行输入 / 打开格式清单，上下键选择、Return 插入、Esc 关闭，插入后可直接填写。正文Tab插入缩进，列表Tab／⇧Tab调整当前项层级。无序列表的项目符号按实心圆点、空心圆点、小方块循环。成对标点默认补齐，Markdown反引号按实际输入保留。⌘Z 可撤销修改。',
    'Edit headings, lists, links and tables in their formatted layout. Start a line with 1–6 # characters and a space for a heading; a faint prefix appears while editing its markers. Manually typed Markdown retains your line breaks; format commands may add separators as needed. On an empty line, type / for formats, use Up or Down to select, Return to insert, and Esc to close, then continue typing. Tab inserts indentation in prose; Tab or ⇧Tab changes a list item’s level. Unordered lists cycle through filled circles, hollow circles and squares. Paired punctuation is completed automatically; Markdown backticks retain the characters you type. Use ⌘Z to undo.'],
  ['有序列表', 'Numbered lists',
    '插入或删除列表项后，后续同级编号自动调整，保留该组起始编号。仅隔空行时，通过 / 插入有序列表会接续前一列表。右键点击序号，可将当前整组从1重新编号，或接续前一组同级有序列表。编号修改可撤销和重做。',
    'Inserting or deleting an item updates later numbers at the same level and preserves the list’s starting number. Across blank lines, inserting a numbered list with / continues the preceding list. Right-click a number to restart the whole current list at 1 or continue the preceding list at the same level. Numbering changes can be undone and redone.'],
  ['复制与章节操作', 'Copying and section actions',
    '按 ⌘C 复制选中文字；没有选区时复制光标所在段落。编辑时右键可选择“复制段落”或“复制选中文字”。前者复制指针所在的段落，后者使用已有选区。Markdown 段落可带格式粘贴到 Markfine 或 Word。右键目录标题可复制、剪切或删除整章，包含子章节。',
    'Press ⌘C to copy selected text, or the paragraph at the caret when there is no selection. In editing mode, Copy Paragraph in the context menu copies the paragraph under the pointer; Copy Selected Text uses your existing selection. Paste Markdown paragraphs with formatting in Markfine or Word. Right-click an outline heading to copy, cut or delete its section and subsections.'],
  ['表格选择', 'Table selection',
    '插入表格后从首个表头填写，Tab／⇧Tab切换单元格。逐行输入表格语法，语法成立时即显示网格，可继续填写。单元格支持行内格式，块级格式在表格外设置。无文字选区时，⌘C复制当前单元格文字；源码模式无选区时复制整表。跨单元格拖动或Shift点击可选择矩形区域，右键可复制整表Markdown。',
    'A new table starts in its first header cell. Use Tab or ⇧Tab to move between cells. Typed table syntax appears as an editable grid as soon as it becomes valid. Cells support inline formatting; apply block formats outside the table. With no selection, ⌘C copies the current cell text; in source mode it copies the whole table. Drag across cells or Shift-click to select a rectangle, or copy the whole table Markdown from its context menu.'],
  ['纯文本与代码', 'Plain text and code',
    '纯文本和代码文件提供原文编辑与只读查看，常见语言离线高亮。HTML、SVG及脚本均只显示原文，不预览网页、不执行代码或加载引用资源。支持UTF-8及带BOM的UTF-16/32，文件上限16MiB；无法无损识别编码时保留原文件。纯文本仅粘贴文本。',
    'Edit plain text and code or view the original text read-only, with offline highlighting for common languages. HTML, SVG and scripts remain source text: no web preview, code execution or referenced resources. UTF-8 and BOM-marked UTF-16/32 are supported, up to 16 MiB. Unrecognized encodings leave the file unchanged. Plain text files paste text only.'],
  ['最近打开', 'Recent locations',
    '点击主页返回欢迎页，不关闭文档或文件夹。最近记录可单条或批量移除，清空也包括隐藏记录，不删除文件。首选项可设置合计0–1000条，默认20；调低时移除最旧的超额记录，设为0停止新增。文件夹导航打开的文件默认隐藏，可在最近记录或首选项调整显示。',
    'Click Home to return to the welcome page without closing documents or the folder. Remove recent locations individually or in batches; clearing also removes hidden records, not files. Set the combined limit to 0–1000 in Preferences, default 20. Lowering it removes the oldest excess records; 0 stops recording. Folder-navigation files are hidden by default and can be shown in recent locations or Preferences.'],
  ['编辑模式与源代码', 'Editing mode and source',
    '在底栏“编辑选项”选择所见即所得或源代码，也可按 ⌘/ 切换。两个视图共用正文、选区和撤销历史。受支持的静态 HTML 可排版显示，将光标移入片段即可编辑原文。',
    'Choose Live editing or Source in Editing Options in the status bar, or press ⌘/ to switch. Both views share the text, selection and undo history. Supported static HTML is rendered in place; move the caret into a fragment to edit its source.'],
  ['图表与图片', 'Diagrams and images',
    '点击 Mermaid 图表的“放大查看”可独立缩放和拖动浏览；“保存 PNG…”按 100% 尺寸保存完整图表。点击保存成功通知可在访达定位文件。右键图片可复制原图、本地绝对路径或远程图片链接。',
    'Choose Enlarge on a Mermaid diagram to zoom and pan it independently. Save PNG… saves the whole diagram at 100% size. Click the success notification to reveal the file in Finder. Right-click an image to copy the original, a local absolute path, or a remote link.'],
  ['专注编辑', 'Focus editing',
    '专注编辑默认开启，突出当前段落，并淡化周围内容。在底栏“编辑选项”或首选项可选经典置灰或渐进柔焦，并调整柔焦强度。所见即所得和源代码共用这些设置；阅读时暂时停用效果。',
    'Focus editing is on by default. It keeps the current paragraph clear while softening the surrounding content. Choose classic dimming or progressive blur and adjust the strength in Editing Options or Preferences. Live editing and Source share these settings. Reading pauses the effect.'],
  ['阅读模式', 'Reading mode',
    '点击底栏左侧的模式按钮或按 ⇧⌘R 切换编辑与阅读。阅读时隐藏文件树和编辑选项，保留字数和实际编码。鼠标移到窗口顶部或点击“标签页”可浮出标签栏。注释在阅读和输出时隐藏，代码示例仍显示。再次点击模式按钮或按 Esc 返回编辑；Esc 优先关闭查找。',
    'Use the mode button on the left of the status bar or press ⇧⌘R to switch between editing and reading. Reading hides the file tree and editing options and keeps the text count and encoding. Move the pointer to the top or click Tabs to reveal the tab bar. Comments are hidden in reading and output; code examples remain visible. Use the mode button or Esc to return to editing. Esc closes Find first.'],
  ['查找与替换', 'Find and Replace',
    '用 ⌘G／⇧⌘G 或查找框的箭头在匹配项间移动。阅读时选中文字后按 ⌘F，查找框会带入所选文字；返回编辑后可使用替换。',
    'Use ⌘G, ⇧⌘G or the Find arrows to move between matches. In reading mode, select text and press ⌘F to fill the query with your selection. Return to editing to replace text.'],
  ['文档与章节导航', 'Document and section navigation',
    '按住 ⌘ 单击链接可打开目标。本地 Markdown 在应用内打开，章节链接定位标题，网址由默认浏览器打开。省略后缀的本地链接默认尝试在指定目录内查找唯一同名文件；多个同名文件时需在链接中写明后缀，可在首选项关闭补全。文件树高亮当前活动文件，包括从访达打开的树内文件。用文件树顶部的定位按钮或“显示 → 在文件树中定位当前文件”展开目标的上级目录并滚动到文件。单击文件可临时预览，双击文件名或标签名可固定标签。过长的活动或悬停标签文字可横向滚动，关闭按钮保持固定。',
    'Hold ⌘ and click a link to open it. Local Markdown opens in Markfine, section links locate headings, and web links open in your default browser. For local links with omitted extensions, Markfine tries to find a unique matching filename in the linked folder by default. Specify the extension when multiple files match, or turn matching off in Preferences. The file tree highlights the active file, including files opened from Finder. Use its reveal button or View → Reveal Current File in File Tree to expand the parent folders and scroll to the file. Single-click a file to preview it, or double-click its name or tab to keep it open. Overflowing active or hovered tab text scrolls horizontally; close buttons stay fixed.'],
  ['外观设置', 'Appearance settings',
    '按 ⌘, 打开首选项，设置界面语言、字体、外观、行号和专注编辑。编辑与阅读可分别设置页面背景、行距和缩放。浅色外观下，页面背景默认为纯白，也可选择纸质、牛皮纸或护眼效果。欢迎页共用同一背景，纸质和牛皮纸纹理延伸至原生标题栏。窗口标题栏的拖动和双击遵循 macOS 设置。行距提供紧凑、默认、宽松及自定义选项。拖动侧栏靠近正文的边缘可调整宽度。',
    'Press ⌘, to open Preferences and set language, fonts, appearance, line numbers and focus editing. Editing and reading have separate page background, line spacing and zoom settings. In light appearance the default background is Pure white; Paper, Kraft paper and Soft green are also available. The welcome page shares the same background, and Paper and Kraft paper textures extend to the native title bar. Title-bar dragging and double-click follow macOS settings. Choose Compact, Default, Relaxed or custom spacing. Drag a sidebar’s inner edge to resize it.'],
  ['图片显示比例', 'Image display size',
    '⌘V 可粘贴图片或从访达复制的单个 PNG、JPEG、GIF、TIFF 图片文件。GIF 保留动画。小图默认按原始尺寸显示，大图自动缩小到正文可用宽度。在所见即所得编辑中，点击图片后可从图片右上角的比例按钮选择相对原图的比例或自定义，也可使用右键菜单。显示宽度始终不超过正文宽度。手动尺寸以 Obsidian 图片宽度写法保存，选择“自动适应正文”恢复自动显示。',
    'Paste an image or a single PNG, JPEG, GIF or TIFF file copied in Finder with ⌘V. GIF animation is preserved. Small images retain their original size; larger images fit the available text width. In Live editing, click an image and use its top-right size button, or its context menu, to choose a percentage of the original or a custom value. Manual widths are saved using Obsidian image syntax, within the available text width. Choose Automatic fit to restore automatic sizing.'],
  ['图片存储', 'Image storage',
    '首选项的“图片与存储”分组可选择本地或 S3。本地图片保存在同级 <文档名>.assets 文件夹，移动文档时请一并移动。S3 配置保存后用于新粘贴的图片；凭据存入系统钥匙串，读取方式可选凭据读取或公开链接。上传中可取消；上传失败后可重试、改为本地或取消。',
    'Choose Local or S3 in Images & Storage preferences. Local images are stored in a sibling <document-name>.assets folder; move it with the document. Saved S3 settings apply to new pasted images. Credentials are stored in Keychain, with credential-based or public-link image access. Cancel during upload; after an upload fails, retry, use local storage, or cancel.'],
  ['图片加载', 'Image loading',
    '编辑和阅读默认加载文档目录内及同一个已打开文件夹内的图片。范围外的本地图片和普通远程图片默认不加载。提示中的“本次加载”只对当前文档现有的引用有效，关闭文档后失效。点占位符查看链接，不会打开图片。首选项的两个开关可分别允许以后自动加载。开启本地开关后，别人分享的文档也可能显示它引用的本机图片；开启远程开关后，HTTPS 服务器可能获知你的 IP 和访问时间。S3 和 Finder 快速查看的规则不变。',
    'Editing and reading load images in the document’s folder or the same open folder by default. Other local and ordinary remote images are blocked by default. Load once applies to existing references in the current document until you close it. Click a placeholder to see the link without opening it. To load images automatically, use the two separate switches in Preferences. A shared document can display referenced images on this Mac if you enable the local switch. If you enable the remote switch, HTTPS servers may learn your IP address and access time. S3 and Finder Quick Look rules are unchanged.'],
  ['检查更新', 'Check for Updates',
    '自动检查默认开启，按当前时区的自然日最多尝试一次，也可通过“Markfine → 检查更新…”手动检查。发现新版后，可从 Markfine 菜单查看更新说明，再决定是否前往下载。',
    'Automatic checks are on by default and run at most once a day in your current time zone. Choose Markfine → Check for Updates… to check manually. When an update is found, open its release notes from the Markfine menu and decide whether to download it.'],
  ['文件和 Git', 'Files and Git',
    '用文件树管理或新建 Markdown。磁盘内容更新时，干净文档可自动刷新；存在未保存编辑时，右键正文可选择“从磁盘刷新文档”并确认是否放弃修改。点击底栏右侧 Git 状态，再选“打开面板”，可查看差异、暂存、提交和处理冲突。Git 需要自行安装。',
    'Manage and create Markdown files in the file tree. Clean documents can refresh when a file changes on disk. To reload a document with unsaved edits, right-click the body, choose Refresh Document from Disk and confirm. Open the Git menu on the right of the status bar, then choose Open Panel to inspect diffs, stage, commit and resolve conflicts. Install Git separately.'],
  ['导出与打印', 'Export and printing',
    '通过“文件 → 导出…”或 ⇧⌘E 导出 PDF／Word。默认使用首选项的阅读行间距和中英文字体；成功导出后，PDF 和 Word 分别记住调整过的排版。可在导出面板恢复跟随首选项。PDF 包含可跳转的标题书签，Word 保留标题导航层级；单独一行的图片居中且不缩进。⌘P 打开打印面板。点击导出成功的系统通知可在 Finder 显示文件。',
    'Choose File → Export or press ⇧⌘E to export PDF or Word. Defaults use the reading spacing and Chinese / English fonts from Preferences. PDF and Word remember adjusted layouts separately after a successful export; use Follow Preferences in the export panel to restore the defaults. PDF has navigable heading bookmarks; Word retains heading levels. Images on their own line are centered without indentation. Press ⌘P to print. Click a successful export notification to reveal the file in Finder.'],
  ['Finder 快速查看', 'Finder Quick Look',
    '在 Finder 选中 Markdown 文件并按空格，可通过 Markfine 扩展查看离线排版。Mermaid 直接显示源码；无法加载的图片只显示原来的 Markdown 引用。macOS 选择可用扩展，必要时可在系统设置中检查快速查看扩展。',
    'Select a Markdown file in Finder and press Space to preview it offline with the Markfine extension. Mermaid appears as source without an added label. Images that cannot load show only the original Markdown reference. macOS chooses the extension; check Quick Look extensions in System Settings if needed.'],
  ['隐私与日志', 'Privacy and logs',
    '文档编辑、图表和导出在本机处理。配置 S3 后，图片传输使用指定的存储服务。错误日志仅记录本机运行事件及错误类型。Markfine 菜单中的“缓存清理…”可查看并清理应用运行数据，S3 凭据可在图片与存储设置中单独删除。',
    'Editing, diagrams and export are processed locally. After S3 is configured, image transfers use the specified storage service. Error logs contain only local runtime events and error types. Use Clear App Data in the Markfine menu to review and remove runtime data, and remove S3 credentials separately in Images & Storage.']
];

export function showHelp(dialog: HTMLDialogElement, userGuide = false, topic?: string): void {
  dialog.replaceChildren(); dialog.setAttribute('aria-label', userGuide ? t('Markfine 帮助', 'Markfine Help') : t('快捷键说明', 'Keyboard shortcuts'));
  const header = document.createElement('header'); header.className = 'help-header';
  const title = document.createElement('h2'); title.textContent = userGuide ? t('Markfine 帮助', 'Markfine Help') : t('快捷键说明', 'Keyboard shortcuts'); title.tabIndex = -1; title.autofocus = true;
  const close = document.createElement('button'); close.textContent = t('完成', 'Done'); close.onclick = () => dialog.close(); header.append(title, close); dialog.append(header);
  if (userGuide) for (const [zh, en, textZH, textEN] of guide) {
    const section = document.createElement('section'), heading = document.createElement('h3'), text = document.createElement('p');
    section.dataset.topic = en;
    heading.textContent = t(zh, en); text.textContent = t(textZH, textEN); section.append(heading, text); dialog.append(section);
  } else {
    const legend = document.createElement('p'); legend.textContent = '⌘ Command · ⌥ Option · ⇧ Shift · ⌃ Control'; dialog.append(legend);
    for (const group of shortcutGroups) {
      const heading = document.createElement('h3'); heading.textContent = t(group.zh, group.en); const table = document.createElement('table');
      for (const [zh, en, key] of group.rows) { const row = table.insertRow(); row.insertCell().textContent = t(zh, en); row.insertCell().textContent = key === '@openLink' ? t('⌘K / ⌘单击', '⌘K / ⌘click') : key === '@gestures' ? t('⌘滚轮 · 双指捏合', '⌘wheel · Pinch') : key; }
      dialog.append(heading, table);
    }
  }
  if (!dialog.open) dialog.showModal(); title.focus({ preventScroll: true }); dialog.scrollTop = 0;
  if (topic) [...dialog.querySelectorAll('section')].find(section => section.dataset.topic === topic)?.scrollIntoView({ block: 'start' });
}
