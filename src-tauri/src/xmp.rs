use crate::models::{XmpColorLabelSet, XmpInteropConfig};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const XPACKET_UUID: &str = "W5M0MpCehiHzreSzNTczkc9d";

/// 临时文件名的进程内自增序号：保证并发写同一图片时每个线程持有**各自**的
/// 临时文件（避免互相 clobber），同时后缀仍不会匹配 `get_xmp_path` / sidecar 规则。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, Default, PartialEq)]
pub struct XmpMetadata {
    pub rating: u8,
    /// Rating = -1（Lightroom / LUMEN RAW 的 reject 约定）
    pub rejected: bool,
    pub label: String,
    pub lens_model: Option<String>,
    pub focal_length: Option<String>,
    pub aperture: Option<String>,
    pub exposure: Option<f32>,
    pub highlights: Option<f32>,
    pub shadows: Option<f32>,
    pub temperature: Option<f32>,
    pub tint: Option<f32>,
    pub contrast: Option<f32>,
    /// 是否经 ACR / Photoshop 精修过（issue #200）。
    ///
    /// 判据是 `crs:HasSettings="True"` —— Adobe 把 Camera Raw 设置写进 sidecar 时
    /// 才会带上这个**属性**。不能退化成「含 `crs:`」：本应用自己的调色面板也写
    /// `crs:Exposure2012` 等，但用的是元素形式、且不带 `HasSettings`（见
    /// `our_own_tone_edit_is_not_acr_edited`）。
    pub acr_edited: bool,
    /// 非破坏性方向覆写（`tiff:Orientation`，取值 1..=8）。
    pub orientation: Option<u32>,
    /// Photo Mechanic 色标等级（`photoshop:Urgency`，1..=8；1-5 映射红/黄/绿/蓝/紫）。
    pub urgency: Option<u8>,
    /// IPTC 关键词（`dc:subject`）。
    pub keywords: Vec<String>,
    /// IPTC 说明/描述（`dc:description`）。
    pub caption: Option<String>,
    /// IPTC 标题（`photoshop:Headline`）。
    pub headline: Option<String>,
    /// IPTC 作者（`dc:creator`）。
    pub creator: Option<String>,
    /// IPTC 版权（`dc:rights`）。
    pub copyright: Option<String>,
}

/// 批量关键词写入模式：追加去重或整体替换。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeywordMergeMode {
    Append,
    Replace,
}

impl Default for KeywordMergeMode {
    fn default() -> Self {
        Self::Append
    }
}

/// 批量 IPTC 元数据更新补丁：`None` 表示本次不修改该字段，`Some` 表示写入（空串/空数组表示清除）。
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IptcPatch {
    pub keywords: Option<Vec<String>>,
    #[serde(default)]
    pub keyword_merge_mode: KeywordMergeMode,
    pub caption: Option<String>,
    pub headline: Option<String>,
    pub creator: Option<String>,
    pub copyright: Option<String>,
}

impl IptcPatch {
    pub fn has_any(&self) -> bool {
        self.keywords.is_some()
            || self.caption.is_some()
            || self.headline.is_some()
            || self.creator.is_some()
            || self.copyright.is_some()
    }
}

/// 标记本次写入显式托管的扩展字段（未勾选/未触及的第三方块字段一律原样保留）。
#[derive(Debug, Clone, Copy, Default)]
struct ManagedFields {
    urgency: bool,
    keywords: bool,
    caption: bool,
    headline: bool,
    creator: bool,
    copyright: bool,
}

const DC_NS_URI: &str = "http://purl.org/dc/elements/1.1/";
const PHOTOSHOP_NS_URI: &str = "http://ns.adobe.com/photoshop/1.0/";

/// 内部规范色标 -> Photo Mechanic `photoshop:Urgency`（1..=5）。
pub(crate) fn canonical_to_urgency(canonical: &str) -> Option<u8> {
    match canonical.trim().to_ascii_lowercase().as_str() {
        "red" => Some(1),
        "yellow" => Some(2),
        "green" => Some(3),
        "blue" => Some(4),
        "purple" => Some(5),
        _ => None,
    }
}

/// Photo Mechanic `photoshop:Urgency`（1..=5）-> 内部规范色标。
pub(crate) fn urgency_to_canonical(urgency: u8) -> Option<&'static str> {
    match urgency {
        1 => Some("Red"),
        2 => Some("Yellow"),
        3 => Some("Green"),
        4 => Some("Blue"),
        5 => Some("Purple"),
        _ => None,
    }
}

fn resolve_label_with_config(
    raw_label: &str,
    urgency: Option<u8>,
    config: &XmpInteropConfig,
) -> String {
    let from_label = config.color_labels.xmp_to_canonical(raw_label);
    let from_urgency = if config.urgency_dual_sync {
        urgency.and_then(urgency_to_canonical)
    } else {
        None
    };

    let resolved = if config.urgency_dual_sync
        && config.urgency_read_precedence == "photoshop_urgency"
    {
        from_urgency.or(from_label)
    } else {
        from_label.or(from_urgency)
    };

    match resolved {
        Some(canonical) => canonical.to_string(),
        None => raw_label.trim().to_string(),
    }
}

fn dedupe_keywords(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_lowercase()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

/// 提取 `<tag>...</tag>` 内的 `<rdf:li ...>value</rdf:li>` 列表（用于 `dc:subject` / `dc:description` / `dc:creator` / `dc:rights`）。
fn extract_rdf_list_items(content: &str, tag_name: &str) -> Vec<String> {
    let open_prefix = format!("<{}", tag_name);
    let close_tag = format!("</{}>", tag_name);
    let Some(start) = content.find(&open_prefix) else {
        return Vec::new();
    };
    let after_prefix = &content[start + open_prefix.len()..];
    // 确保不是前缀误匹配（如 `<dc:subjectFoo>`）
    let Some(next_char) = after_prefix.chars().next() else {
        return Vec::new();
    };
    if !matches!(next_char, '>' | ' ' | '\t' | '\r' | '\n') {
        return Vec::new();
    }
    let Some(gt_rel) = after_prefix.find('>') else {
        return Vec::new();
    };
    let body_start = start + open_prefix.len() + gt_rel + 1;
    let Some(close_rel) = content[body_start..].find(&close_tag) else {
        return Vec::new();
    };
    let inner = &content[body_start..body_start + close_rel];

    let mut out = Vec::new();
    let mut cursor = 0usize;
    while let Some(li_rel) = inner[cursor..].find("<rdf:li") {
        let li_start = cursor + li_rel;
        let after_li = &inner[li_start + "<rdf:li".len()..];
        let Some(li_gt) = after_li.find('>') else {
            break;
        };
        let val_start = li_start + "<rdf:li".len() + li_gt + 1;
        let Some(li_end_rel) = inner[val_start..].find("</rdf:li>") else {
            break;
        };
        let raw_val = inner[val_start..val_start + li_end_rel].trim();
        if !raw_val.is_empty() {
            out.push(unescape_xml(raw_val));
        }
        cursor = val_start + li_end_rel + "</rdf:li>".len();
    }
    out
}

fn extract_rdf_alt_first(content: &str, tag_name: &str) -> Option<String> {
    extract_rdf_list_items(content, tag_name)
        .into_iter()
        .next()
        .or_else(|| extract_tag_value(content, tag_name))
}

fn extract_dc_creator(content: &str) -> Option<String> {
    let items = extract_rdf_list_items(content, "dc:creator");
    if !items.is_empty() {
        Some(items.join(", "))
    } else {
        extract_tag_value(content, "dc:creator")
    }
}

fn extract_urgency(content: &str) -> Option<u8> {
    extract_tag_value(content, "photoshop:Urgency")
        .and_then(|s| s.parse::<u8>().ok())
        .filter(|v| (1..=8).contains(v))
}

/// Get the expected .xmp sidecar path for a given image file
pub fn get_xmp_path(image_path: &Path) -> PathBuf {
    image_path.with_extension("xmp")
}

/// `.acr` 旁车扩展名（issue #206）。旁车命名规则唯一归属在本模块。
pub(crate) const ACR_SIDECAR_EXTENSION: &str = "acr";

/// 宿主路径旁的同名 `.xmp` 侧边栏是否存在。
#[allow(dead_code)]
pub(crate) fn xmp_sidecar_exists(image_path: &Path) -> bool {
    image_path.with_extension("xmp").exists()
}

/// 宿主路径旁的同名 `.acr` 编辑旁车是否存在。
///
/// `.acr` 只属于非 RAW 宿主（JPG/TIFF 等）；RAW 不认 `.acr`，调用方必须先按
/// 扩展名判宿主类型，RAW 旁误放的 `.acr` 不得当成有效旁车（issue #206）。
#[allow(dead_code)]
pub(crate) fn acr_sidecar_exists(image_path: &Path) -> bool {
    image_path.with_extension(ACR_SIDECAR_EXTENSION).exists()
}

/// Check if a recognizable sidecar exists next to the image.
///
/// 宿主类型由调用方按扩展名给出：RAW 宿主只认 `.xmp`；非 RAW 宿主认 `.xmp` 与
/// `.acr`（issue #206）。命名规则只在这里写一遍。
#[allow(dead_code)]
pub(crate) fn check_sidecar_exists(image_path: &Path, is_raw: bool) -> bool {
    xmp_sidecar_exists(image_path) || (!is_raw && acr_sidecar_exists(image_path))
}

/// 解析 `xmp:Rating` -> `(是否淘汰, 星级)`。
///
/// **刻意不走 `extract_tag_value`**：那条按"标签缺失/值非数字即 None"处理，
/// 而 Rating 需要区分 `-1`（Lightroom / LUMEN RAW 的 reject 约定）与 `0..5`，
/// 且**不能**把 `-1` 的符号丢掉（旧实现用裸数字扫描，`-1` 被读成 1 星，
/// 是一次静默数据损坏）。
fn parse_rating(content: &str) -> (bool, u8) {
    let Some(pos) = content.find("xmp:Rating") else {
        return (false, 0);
    };
    let slice = &content[pos..content.len().min(pos + 40)];
    let after = &slice["xmp:Rating".len()..];
    let Some(gt) = after.find('>') else {
        return (false, 0);
    };
    let raw: String = after[gt + 1..]
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '-')
        .collect();
    match raw.parse::<i32>() {
        Ok(v) => (v < 0, v.clamp(0, 5) as u8),
        Err(_) => (false, 0),
    }
}

/// 取调色标签并解析为 f32。
///
/// 六个滑杆字段此前各写一遍 `extract_tag_value(...).and_then(|s| s.parse().ok())`。
/// 「标签缺失」与「值不是数字」在这里统一塌成 `None` —— 对调色而言两者等价
/// （都用默认值），分开处理只会让调用点多一个 match。
///
/// 需要区分「有值但超量程」的调用方（见 temperature 的回退）必须自己补 filter。
fn extract_f32(content: &str, tag_name: &str) -> Option<f32> {
    extract_tag_value(content, tag_name).and_then(|s| s.parse::<f32>().ok())
}

/// 只取元素形式的 `<tag>value</tag>`，不匹配 `tag="value"` 属性。
///
/// 读侧需要区分「App 旧块里的相对 tint 元素」与「ACR 主块里的绝对 tint 属性」；
/// `extract_tag_value` 的元素优先会让前者胜出，但后者在没有元素时仍会被误读。
fn extract_element_f32(content: &str, tag_name: &str) -> Option<f32> {
    let open_tag = format!("<{}>", tag_name);
    let close_tag = format!("</{}>", tag_name);
    let start = content.find(&open_tag)?;
    let after = &content[start + open_tag.len()..];
    let end = after.find(&close_tag)?;
    after[..end].trim().parse::<f32>().ok()
}

/// 转义 XML 特殊字符，并剔除 XML 1.0 非法的 ASCII 控制字符（保留 `\t`、`\n`、`\r`）。
fn escape_xml(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c if c.is_ascii_control() && !matches!(c, '\t' | '\n' | '\r') => {}
            c => out.push(c),
        }
    }
    out
}

/// 单遍反转义 XML 字符实体，避免 `&amp;lt;` 之类在往返读写时被双重反转义或双重转义。
fn unescape_xml(value: &str) -> String {
    if !value.contains('&') {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp..];
        if let Some(after) = rest.strip_prefix("&amp;") {
            out.push('&');
            rest = after;
        } else if let Some(after) = rest.strip_prefix("&lt;") {
            out.push('<');
            rest = after;
        } else if let Some(after) = rest.strip_prefix("&gt;") {
            out.push('>');
            rest = after;
        } else if let Some(after) = rest.strip_prefix("&quot;") {
            out.push('"');
            rest = after;
        } else if let Some(after) = rest.strip_prefix("&apos;") {
            out.push('\'');
            rest = after;
        } else if let Some(after_hash) = rest.strip_prefix("&#") {
            if let Some(semi) = after_hash.find(';') {
                let num = &after_hash[..semi];
                let parsed =
                    if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
                        u32::from_str_radix(hex, 16).ok()
                    } else {
                        num.parse::<u32>().ok()
                    };
                if let Some(ch) = parsed.and_then(char::from_u32) {
                    if !ch.is_ascii_control() || matches!(ch, '\t' | '\n' | '\r') {
                        out.push(ch);
                        rest = &after_hash[semi + 1..];
                        continue;
                    }
                }
            }
            out.push('&');
            rest = &rest[1..];
        } else {
            out.push('&');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out
}

/// Extract tag value from XML string (handles both <tag>value</tag> and tag="value")
fn extract_tag_value(content: &str, tag_name: &str) -> Option<String> {
    let open_tag = format!("<{}>", tag_name);
    let close_tag = format!("</{}>", tag_name);
    if let Some(start_idx) = content.find(&open_tag) {
        let after_tag = &content[start_idx + open_tag.len()..];
        if let Some(end_idx) = after_tag.find(&close_tag) {
            let val = after_tag[..end_idx].trim();
            if !val.is_empty() {
                return Some(unescape_xml(val));
            }
        }
    }
    let attr_prefix = format!("{}=\"", tag_name);
    if let Some(start_idx) = content.find(&attr_prefix) {
        let after_attr = &content[start_idx + attr_prefix.len()..];
        if let Some(end_idx) = after_attr.find('\"') {
            let val = after_attr[..end_idx].trim();
            if !val.is_empty() {
                return Some(unescape_xml(val));
            }
        }
    }
    None
}

/// Read full metadata (rating, label, lens, focal length, aperture, urgency, IPTC) from an existing XMP sidecar
pub fn read_xmp_full(xmp_path: &Path) -> Option<XmpMetadata> {
    read_xmp_full_with_config(xmp_path, &XmpInteropConfig::default())
}

/// Read full metadata using the active XMP interoperability configuration (label set + urgency precedence).
pub fn read_xmp_full_with_config(
    xmp_path: &Path,
    config: &XmpInteropConfig,
) -> Option<XmpMetadata> {
    let content = fs::read_to_string(xmp_path).ok()?;
    let has_acr = has_acr_settings_block(&content);

    // ACR 精修痕迹（issue #200）：只有 Adobe 写 Camera Raw 设置时才带 HasSettings 属性。
    // 属性值大小写随版本可能是 `True` / `true`，两种都认。
    //
    // **刻意不认** `crs:HasSettings='True'`（单引号）与 `crs:HasSettings = "True"`
    // （等号带空格）：Adobe XMP Toolkit 序列化属性恒用双引号、无空格（本机 4 份
    // 真机 sidecar 逐一核对过）。真做等价化就要引入属性解析，等于为一个没出现过的
    // 写法重写 XML 扫描；`.acr` 旁证是第二道网，漏判成本可控。
    let acr_edited = content.contains("crs:HasSettings=\"True\"")
        || content.contains("crs:HasSettings=\"true\"");

    // Parse xmp:Rating (0..5). Lightroom/LUMEN RAW use -1 for "reject";
    // the old bare digit scan turned -1 into 1 star (silent data corruption).
    let (rejected, rating) = parse_rating(&content);

    let raw_label = extract_tag_value(&content, "xmp:Label").unwrap_or_default();
    let urgency = extract_urgency(&content);
    let label = resolve_label_with_config(&raw_label, urgency, config);

    let lens_model = extract_tag_value(&content, "aux:LensModel")
        .or_else(|| extract_tag_value(&content, "aux:Lens"));
    let focal_length = extract_tag_value(&content, "exif:FocalLength");
    let aperture = extract_tag_value(&content, "exif:FNumber");

    let keywords = dedupe_keywords(extract_rdf_list_items(&content, "dc:subject"));
    let caption = extract_rdf_alt_first(&content, "dc:description");
    let headline = extract_tag_value(&content, "photoshop:Headline");
    let creator = extract_dc_creator(&content);
    let copyright = extract_rdf_alt_first(&content, "dc:rights");

    let exposure = extract_f32(&content, "crs:Exposure2012");
    let highlights = extract_f32(&content, "crs:Highlights2012");
    let shadows = extract_f32(&content, "crs:Shadows2012");
    // ACR 的 `crs:Tint` 是绝对色调（典型 +16，可到 -100..100 但语义是相机基准），
    // App 的 tint 是相对 ±100 偏移。ACR settings 块存在时，只有 App 自己写的
    // `gc:Tint2012` 或旧 App 块里的 `<crs:Tint>` 元素能当相对值；ACR 的 tint 属性
    // 绝不能灌进滑杆（issue #208 R2）。
    let tint = extract_f32(&content, "gc:Tint2012").or_else(|| {
        if has_acr {
            // 只认本方块里的旧元素；ACR 主块里同名的元素/属性都是 ACR 绝对色调。
            find_our_block_range(&content)
                .and_then(|(start, end)| extract_element_f32(&content[start..end], "crs:Tint"))
        } else {
            extract_f32(&content, "crs:Tint")
        }
    });
    let contrast = extract_f32(&content, "crs:Contrast2012");
    // temperature 单独处理：App 私有值优先（ACR 块里的 gc:Temperature2012），
    // 再回退 2012 标签；最后回退旧标签，且**必须**过滤量程。
    // 历史宿主写下的绝对色温（5350/5500）不是滑杆值，灌进去等于复现那个 bug。
    let temperature = extract_f32(&content, "gc:Temperature2012")
        .or_else(|| extract_f32(&content, "crs:Temperature2012"))
        .or_else(|| {
            extract_f32(&content, "crs:Temperature")
                .filter(|v| (-100.0..=100.0).contains(v))
        });
    let orientation = extract_tag_value(&content, "tiff:Orientation")
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&v| (1..=8).contains(&v));

    Some(XmpMetadata {
        rating,
        rejected,
        label,
        lens_model,
        focal_length,
        aperture,
        exposure,
        highlights,
        shadows,
        temperature,
        tint,
        contrast,
        acr_edited,
        orientation,
        urgency,
        keywords,
        caption,
        headline,
        creator,
        copyright,
    })
}

/// 轻量读取图片同名 `.xmp` 中的 `tiff:Orientation`（1..=8）；缺失或非法返回 `None`。
pub(crate) fn read_xmp_orientation(image_path: &Path) -> Option<u32> {
    let xmp_path = get_xmp_path(image_path);
    let content = fs::read_to_string(&xmp_path).ok()?;
    extract_tag_value(&content, "tiff:Orientation")
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|&v| (1..=8).contains(&v))
}

/// 主路径或配对 JPG 旁是否存在同名 `.acr`（issue #203）。
///
/// `.acr` 是 ACR 点「完成」时写在**图片旁边**的旁证；分目录摆放（`RAW/` 与
/// `JPG/`）时它可能只落在 JPG 侧。所有判据一律看两侧 —— 只看主路径会让同一组
/// 照片在「扫描 / 刷新」与「选片集 / 冲突裁决」里出现两套标记。
///
/// 已经读过 sidecar 的调用点（扫描、选片集）用这一条拼 `.acr` 部分即可，别
/// 为此多读一次文件；需要连内容判据一起要的用 [`is_acr_edited_with_pair`]。
pub(crate) fn acr_exists_with_pair(primary: &Path, paired: Option<&Path>) -> bool {
    primary.with_extension("acr").is_file()
        || paired.is_some_and(|p| p.with_extension("acr").is_file())
}

/// 一组照片（主路径 + 配对 JPG）是否经 ACR / Photoshop 精修过（issue #203）。
///
/// 两个信号取或：主路径 sidecar 里的 `crs:HasSettings="True"`（Adobe 写设置时才带），
/// 或主路径/配对 JPG 旁的同名 `.acr`。内容判据仍只读主路径的 sidecar —— 那是唯一一份
/// 真值，配对 JPG 不会有自己的 sidecar。
pub(crate) fn is_acr_edited_with_pair(primary: &Path, paired: Option<&Path>) -> bool {
    read_xmp_full(&get_xmp_path(primary)).is_some_and(|m| m.acr_edited)
        || acr_exists_with_pair(primary, paired)
}

/// 本方（Gallery Culling）拥有的命名空间。
///
/// 这里是这四个 URI 的**唯一真值**：`build_our_description` 生成 xmlns 声明、
/// `splice_our_block` 认本方块，两处都从这里取。此前三处各写一份字面量
/// （含一个 `short_prefix` 反查表），改一处漏两处会让写出的块与认回的块对不上。
/// 反查表随该重复一并删除 —— 有了成对的 (prefix, uri) 就不需要反查。
const OURS_NAMESPACES: [(/* prefix */ &str, /* uri */ &str); 5] = [
    ("xmp", "http://ns.adobe.com/xap/1.0/"),
    ("aux", "http://ns.adobe.com/exif/1.0/aux/"),
    ("exif", "http://ns.adobe.com/exif/1.0/"),
    ("crs", "http://ns.adobe.com/camera-raw-settings/1.0/"),
    ("tiff", "http://ns.adobe.com/tiff/1.0/"),
];

/// Adobe Camera Raw settings 命名空间（`crs`）。
///
/// 只用来认“这是 ACR 自己写的 settings 块”。不能把“含 crs:”当判据：
/// Lightroom 主块也会声明 crs，但只有带 `crs:Version` / `crs:ProcessVersion`
/// 的块才是 ACR 的 settings 封装（见 `is_acr_settings_block`）。
const ACR_NS_URI: &str = "http://ns.adobe.com/camera-raw-settings/1.0/";

/// App 私有相对色温/色调的命名空间。
///
/// ACR 不认识它，但实测（ACR 18.3.1，P1）会把未知命名空间属性原样保留；
/// 因此把“App 相对值”写在这里，既不会和 ACR 的绝对 `crs:Temperature` /
/// `crs:Tint` 抢语义，也不会在 ACR 点“完成”后随独立 App 块一起被删。
const GC_NS_PREFIX: &str = "gc";
const GC_NS_URI: &str = "https://galleryculling.app/ns/1.0";


/// 本方块里 `xmlns:xxx="URI"` 声明行（顺序与 `OURS_NAMESPACES` 一致）。
///
/// 缩进与 `\x20` 转义沿用历史输出：写出的字节必须与既有侧边栏逐字节一致，
/// 否则 Lightroom 会把文件当成模板更换，重写 develop 数据。
///
/// ⚠️ 换行必须是 `\n`（真换行），且**最后一条声明要顺带闭合开标签的 `>`**。
/// 见 `namespace_declarations_use_real_newlines_not_literal_backslash_n`。
fn xmlns_declarations() -> String {
    let total = OURS_NAMESPACES.len();
    OURS_NAMESPACES
        .iter()
        .enumerate()
        .map(|(i, (prefix, uri))| {
            // 末条声明以 `>` 收尾，闭合 `<rdf:Description rdf:about=""`
            let closer = if i + 1 == total { ">\n" } else { "\n" };
            format!("        xmlns:{}=\"{}\"{}", prefix, uri, closer)
        })
        .collect()
}

/// 本方模板**从不**声明的第三方命名空间前缀。
///
/// 旧模板（只有 xmp → aux → exif 三个核心命名空间）的护栏：认到顺序一致还不够，
/// 还得确认它没夹带第三方命名空间——否则可能吞掉 Lightroom 的 develop 数据。
/// 两个模板都不含下列前缀，命中即判第三方块（保持追加，对第三方零风险）。
const FOREIGN_NS_PREFIXES: [&str; 8] = [
    "xmlns:lr=",
    "xmlns:dc=",
    "xmlns:xmpRights=",
    "xmlns:photoshop=",
    "xmlns:Iptc4xmpCore=",
    "xmlns:stEvt=",
    "xmlns:stRef=",
    "xmlns:xmpMM=",
];

/// Lightroom 约定的五色色标。大小写不敏感匹配，写出的永远是这里的大小写。
#[allow(dead_code)]
pub(crate) const LABEL_VALUES: [&str; 5] = ["Red", "Yellow", "Green", "Blue", "Purple"];

/// 校验色标取值，返回规范写法。空串表示"无/清除"。
///
/// 只认 Lightroom 的五个英文色名：写别的值 Lightroom 读不出来，等于把用户的
/// 标记藏进一个没人认识的字符串里。前端快捷键与本函数共用这份清单。
pub(crate) fn validate_label(label: &str) -> Result<&'static str, String> {
    validate_label_with_set(label, &XmpColorLabelSet::default())
}

/// 按当前色标集校验并归一色标值到内部规范色名（`Red` / `Yellow` / `Green` / `Blue` / `Purple` / `""`）。
pub(crate) fn validate_label_with_set(
    label: &str,
    label_set: &XmpColorLabelSet,
) -> Result<&'static str, String> {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        return Ok("");
    }
    label_set.xmp_to_canonical(trimmed).ok_or_else(|| {
        format!(
            "未知的色标值: {}（可选 Red / Yellow / Green / Blue / Purple 或当前色标集对应名称，或空串清除）",
            trimmed
        )
    })
}

/// 一个 `rdf:Description` 开标签是否是 ACR 的 settings 块。
///
/// 判据必须窄：Lightroom 主块也会声明 `crs`，但它没有 `crs:Version` /
/// `crs:ProcessVersion`，不能把调色字段合并进去（否则会吞掉 LR 的 develop 数据，
/// 并让 `lightroom_main_block_with_all_ns_is_not_replaced` 从“追加两块”变成“替换一块”）。
fn is_acr_settings_block(desc: &str) -> bool {
    desc.contains(&format!("xmlns:crs=\"{}\"", ACR_NS_URI))
        && (desc.contains("crs:Version=\"") || desc.contains("crs:ProcessVersion=\""))
}

/// 找到 ACR settings 块的**开标签区间**（含结尾 `>`）。
///
/// 只返回开标签而不是整块：合并只需要改属性；ACR 块内部还有 ToneCurve 等嵌套
/// `rdf:Description`，用“第一个 `</rdf:Description>`”当块尾会截断主块。
fn find_acr_settings_block_open(doc: &str) -> Option<(usize, usize)> {
    let mut cursor = 0usize;
    while let Some(rel) = doc[cursor..].find("<rdf:Description") {
        let start = cursor + rel;
        let open_end = start + doc[start..].find('>')?;
        let end = open_end + 1;
        if is_acr_settings_block(&doc[start..end]) {
            return Some((start, end));
        }
        cursor = end;
    }
    None
}

fn has_acr_settings_block(doc: &str) -> bool {
    find_acr_settings_block_open(doc).is_some()
}

/// 找到 ACR settings 块的完整区间（含嵌套 `rdf:Description`）。
///
/// 合并属性只需要开标签；但若 ACR 块里已经有元素形式的同名调色字段，
/// 只加属性会留下两处值，读侧元素优先会读回旧值。这里按标签嵌套深度找块尾，
/// 只用于删除这几个直接子元素，不用于替换整块。
fn find_acr_settings_block_range(doc: &str) -> Option<(usize, usize)> {
    let (start, open_end) = find_acr_settings_block_open(doc)?;
    let mut depth = 1usize;
    let mut cursor = open_end;
    while depth > 0 {
        let next_open = doc[cursor..]
            .find("<rdf:Description")
            .map(|rel| (cursor + rel, true));
        let next_close = doc[cursor..]
            .find("</rdf:Description>")
            .map(|rel| (cursor + rel, false));
        let (pos, is_open) = match (next_open, next_close) {
            (Some(open), Some(close)) => {
                if open.0 <= close.0 {
                    open
                } else {
                    close
                }
            }
            (Some(open), None) => open,
            (None, Some(close)) => close,
            (None, None) => return None,
        };
        if is_open {
            let tag_end = pos + doc[pos..].find('>')?;
            let tag = &doc[pos..=tag_end];
            let self_closing = tag.trim_end_matches('>').trim_end().ends_with('/');
            if !self_closing {
                depth += 1;
            }
            cursor = tag_end + 1;
        } else {
            depth -= 1;
            cursor = pos + "</rdf:Description>".len();
            if depth == 0 {
                return Some((start, cursor));
            }
        }
    }
    None
}

/// 从区间内删除指定 tag 的元素形式（只用于 ACR 块里的 4 个相对参数）。
fn remove_elements_in_range(doc: &str, start: usize, end: usize, tags: &[&str]) -> String {
    let mut out = String::with_capacity(doc.len());
    out.push_str(&doc[..start]);
    let mut cursor = start;
    loop {
        let next = tags
            .iter()
            .filter_map(|tag| {
                let open = format!("<{}>", tag);
                doc[cursor..end].find(&open).map(|rel| (cursor + rel, *tag))
            })
            .min_by_key(|(pos, _)| *pos);
        let Some((open_start, tag)) = next else {
            break;
        };
        let value_start = open_start + tag.len() + 2; // "<" + tag + ">"
        let close = format!("</{}>", tag);
        let Some(close_rel) = doc[value_start..end].find(&close) else {
            break;
        };
        out.push_str(&doc[cursor..open_start]);
        cursor = value_start + close_rel + close.len();
    }
    out.push_str(&doc[cursor..]);
    out
}

/// 在 `rdf:Description` 开标签的 `>` 前插入一个属性行。
fn insert_attribute(open_tag: &str, attr: &str) -> String {
    let Some(close) = open_tag.rfind('>') else {
        return open_tag.to_string();
    };
    // 防御自闭合标签：`<rdf:Description .../>` 要把属性插在 `/` 前。
    let insert_at = if open_tag[..close].trim_end().ends_with('/') {
        close - 1
    } else {
        close
    };
    format!(
        "{}\n   {}{}",
        &open_tag[..insert_at],
        attr,
        &open_tag[insert_at..]
    )
}

/// 替换开标签里已有属性值；不存在才插入。只匹配属性形式，不碰子元素。
fn set_attribute(open_tag: &str, name: &str, value: &str) -> String {
    let escaped = escape_xml(value);
    let prefix = format!("{}=\"", name);
    if let Some(start) = open_tag.find(&prefix) {
        let value_start = start + prefix.len();
        if let Some(end_rel) = open_tag[value_start..].find('"') {
            let value_end = value_start + end_rel;
            return format!(
                "{}{}{}",
                &open_tag[..value_start],
                escaped,
                &open_tag[value_end..]
            );
        }
    }
    insert_attribute(open_tag, &format!("{}=\"{}\"", name, escaped))
}

/// 把 4 个相对参数 + App 私有色温/色调合并进已有 ACR settings 块。
///
/// - 4 个相对参数用 Adobe 的 `crs:*2012` 属性，ACR 直接读；
/// - 色温/色调用 `gc:Temperature2012` / `gc:Tint2012`，ACR 不读、但会保留；
/// - ACR 自己的 `crs:Temperature` / `crs:Tint` 一律不碰。
fn merge_acr_tone(existing: &str, meta: &XmpMetadata) -> Option<String> {
    let mut attrs: Vec<(&'static str, String)> = Vec::new();
    if let Some(v) = meta.exposure {
        attrs.push(("crs:Exposure2012", format!("{:+.2}", v)));
    }
    if let Some(v) = meta.contrast {
        attrs.push(("crs:Contrast2012", format!("{:+.0}", v)));
    }
    if let Some(v) = meta.highlights {
        attrs.push(("crs:Highlights2012", format!("{:+.0}", v)));
    }
    if let Some(v) = meta.shadows {
        attrs.push(("crs:Shadows2012", format!("{:+.0}", v)));
    }
    if let Some(v) = meta.temperature {
        attrs.push((
            "gc:Temperature2012",
            format!("{:+.0}", v.clamp(-100.0, 100.0)),
        ));
    }
    if let Some(v) = meta.tint {
        attrs.push(("gc:Tint2012", format!("{:+.0}", v.clamp(-100.0, 100.0))));
    }
    if attrs.is_empty() {
        return Some(existing.to_string());
    }

    // 只加属性会留下元素形式的旧值（读侧元素优先）。先把 ACR 块内这 4 个
    // 直接子元素删掉，再在开标签里写属性，保证一个字段只有一处值。
    let (block_start, block_end) = find_acr_settings_block_range(existing)?;
    let cleaned = remove_elements_in_range(
        existing,
        block_start,
        block_end,
        &[
            "crs:Exposure2012",
            "crs:Contrast2012",
            "crs:Highlights2012",
            "crs:Shadows2012",
        ],
    );
    let (start, open_end) = find_acr_settings_block_open(&cleaned)?;
    let mut open_tag = cleaned[start..open_end].to_string();

    let needs_gc_ns = attrs
        .iter()
        .any(|(name, _)| name.starts_with(&format!("{}:", GC_NS_PREFIX)));
    if needs_gc_ns && !open_tag.contains(&format!("xmlns:{}=\"", GC_NS_PREFIX)) {
        open_tag = insert_attribute(
            &open_tag,
            &format!("xmlns:{}=\"{}\"", GC_NS_PREFIX, GC_NS_URI),
        );
    }
    for (name, value) in attrs {
        open_tag = set_attribute(&open_tag, name, &value);
    }

    let mut out = String::with_capacity(cleaned.len() + open_tag.len());
    out.push_str(&cleaned[..start]);
    out.push_str(&open_tag);
    out.push_str(&cleaned[open_end..]);
    Some(out)
}

/// 把评级/色标/镜头/焦距/光圈并入已有 ACR settings 主块（issue #209 R1）。
///
/// ACR 点「完成」会删除独立的第二个 `rdf:Description`（#208 A1 实机证据），
/// 这些字段只写在 App 独立块里会随块一起丢失。并入 ACR 主块后：
/// - 标准 XMP 命名空间（xmp/aux/exif），Lightroom / Bridge / 读侧都可读；
/// - 元素形式与 `build_our_description` 历史写法一致，读侧元素优先口径不变；
/// - 块内同名旧元素先清后写，避免一处字段两处值。
///
/// `write_label` 沿用写入层既有去重口径：本方块之外已有色标时不在主块再写一份。
/// 删除开标签里的某个属性（如 `photoshop:Urgency="1"`），找不到则原样返回。
fn remove_attribute(open_tag: &str, name: &str) -> String {
    let prefix = format!("{}=\"", name);
    let Some(start) = open_tag.find(&prefix) else {
        return open_tag.to_string();
    };
    let val_start = start + prefix.len();
    let Some(end_rel) = open_tag[val_start..].find('"') else {
        return open_tag.to_string();
    };
    let end = val_start + end_rel + 1;
    // 同时清理属性前多余的空白/换行缩进
    let mut cut_start = start;
    while cut_start > 0 && matches!(open_tag.as_bytes()[cut_start - 1], b' ' | b'\t') {
        cut_start -= 1;
    }
    if cut_start > 0 && open_tag.as_bytes()[cut_start - 1] == b'\n' {
        cut_start -= 1;
    }
    format!("{}{}", &open_tag[..cut_start], &open_tag[end..])
}

/// 删除文档区间内指定的标签元素与属性（支持多行嵌套如 `<dc:subject>...</dc:subject>`）。
fn strip_tags_in_slice(slice: &str, tags: &[&str]) -> String {
    let mut out = slice.to_string();
    for tag in tags {
        let open_prefix = format!("<{}", tag);
        let close_tag = format!("</{}>", tag);
        loop {
            let Some(start) = out.find(&open_prefix) else {
                break;
            };
            let after = &out[start + open_prefix.len()..];
            let valid_delim = after
                .chars()
                .next()
                .is_some_and(|c| matches!(c, '>' | ' ' | '\t' | '\r' | '\n'));
            if !valid_delim {
                break;
            }
            let Some(close_rel) = out[start..].find(&close_tag) else {
                break;
            };
            let mut end = start + close_rel + close_tag.len();
            if out[end..].starts_with('\r') {
                end += 1;
            }
            if out[end..].starts_with('\n') {
                end += 1;
            }
            let line_start = out[..start].rfind('\n').map(|i| i + 1).unwrap_or(0);
            let cut = if out[line_start..start]
                .chars()
                .all(|c| c == ' ' || c == '\t')
            {
                line_start
            } else {
                start
            };
            out = format!("{}{}", &out[..cut], &out[end..]);
        }

        // 属性形式（如 `photoshop:Urgency="1"`、`photoshop:Headline="Title"`）
        let attr_prefix = format!("{}=\"", tag);
        loop {
            let Some(start) = out.find(&attr_prefix) else {
                break;
            };
            let val_start = start + attr_prefix.len();
            let Some(end_rel) = out[val_start..].find('"') else {
                break;
            };
            let end = val_start + end_rel + 1;
            let mut cut = start;
            while cut > 0 && matches!(out.as_bytes()[cut - 1], b' ' | b'\t') {
                cut -= 1;
            }
            out = format!("{}{}", &out[..cut], &out[end..]);
        }
    }
    out
}

/// 仅在本方 `rdf:Description` 块之外清理指定的托管标签，保留其余第三方命名空间与内容。
fn strip_managed_tags_outside_our_block(doc: &str, tags: &[&str]) -> String {
    if tags.is_empty() {
        return doc.to_string();
    }
    match find_our_block_range(doc) {
        Some((start, end)) => {
            let before = strip_tags_in_slice(&doc[..start], tags);
            let after = strip_tags_in_slice(&doc[end..], tags);
            format!("{}{}{}", before, &doc[start..end], after)
        }
        None => strip_tags_in_slice(doc, tags),
    }
}

fn format_iptc_and_urgency_tags(
    meta: &XmpMetadata,
    managed: ManagedFields,
) -> (String, bool, bool) {
    let mut out = String::new();
    let mut uses_dc = false;
    let mut uses_photoshop = false;

    if managed.urgency {
        if let Some(u) = meta.urgency.filter(|v| (1..=8).contains(v)) {
            uses_photoshop = true;
            out.push_str(&format!(
                "      <photoshop:Urgency>{}</photoshop:Urgency>\n",
                u
            ));
        }
    }

    if managed.headline {
        if let Some(headline) = meta
            .headline
            .as_deref()
            .map(|h| escape_xml(h.trim()))
            .filter(|h| !h.is_empty())
        {
            uses_photoshop = true;
            out.push_str(&format!(
                "      <photoshop:Headline>{}</photoshop:Headline>\n",
                headline
            ));
        }
    }

    if managed.keywords {
        let keywords = dedupe_keywords(meta.keywords.clone());
        if !keywords.is_empty() {
            uses_dc = true;
            out.push_str("      <dc:subject>\n        <rdf:Bag>\n");
            for kw in keywords {
                let escaped = escape_xml(&kw);
                if !escaped.is_empty() {
                    out.push_str(&format!("          <rdf:li>{}</rdf:li>\n", escaped));
                }
            }
            out.push_str("        </rdf:Bag>\n      </dc:subject>\n");
        }
    }

    if managed.caption {
        if let Some(caption) = meta
            .caption
            .as_deref()
            .map(|c| escape_xml(c.trim()))
            .filter(|c| !c.is_empty())
        {
            uses_dc = true;
            out.push_str(&format!(
                "      <dc:description>\n        <rdf:Alt>\n          <rdf:li xml:lang=\"x-default\">{}</rdf:li>\n        </rdf:Alt>\n      </dc:description>\n",
                caption
            ));
        }
    }

    if managed.creator {
        if let Some(creator) = meta
            .creator
            .as_deref()
            .map(|c| escape_xml(c.trim()))
            .filter(|c| !c.is_empty())
        {
            uses_dc = true;
            out.push_str(&format!(
                "      <dc:creator>\n        <rdf:Seq>\n          <rdf:li>{}</rdf:li>\n        </rdf:Seq>\n      </dc:creator>\n",
                creator
            ));
        }
    }

    if managed.copyright {
        if let Some(copyright) = meta
            .copyright
            .as_deref()
            .map(|c| escape_xml(c.trim()))
            .filter(|c| !c.is_empty())
        {
            uses_dc = true;
            out.push_str(&format!(
                "      <dc:rights>\n        <rdf:Alt>\n          <rdf:li xml:lang=\"x-default\">{}</rdf:li>\n        </rdf:Alt>\n      </dc:rights>\n",
                copyright
            ));
        }
    }

    (out, uses_dc, uses_photoshop)
}

fn effective_managed_for_existing(existing: Option<&str>, explicit: ManagedFields) -> ManagedFields {
    let our_slice = existing.and_then(|doc| {
        find_our_block_range(doc).map(|(s, e)| &doc[s..e])
    });
    let has_in_ours = |tag: &str| our_slice.is_some_and(|s| s.contains(tag));
    ManagedFields {
        urgency: explicit.urgency || has_in_ours("photoshop:Urgency"),
        keywords: explicit.keywords || has_in_ours("dc:subject"),
        caption: explicit.caption || has_in_ours("dc:description"),
        headline: explicit.headline || has_in_ours("photoshop:Headline"),
        creator: explicit.creator || has_in_ours("dc:creator"),
        copyright: explicit.copyright || has_in_ours("dc:rights"),
    }
}

fn managed_tag_names(managed: ManagedFields) -> Vec<&'static str> {
    let mut tags = Vec::new();
    if managed.urgency {
        tags.push("photoshop:Urgency");
    }
    if managed.keywords {
        tags.push("dc:subject");
    }
    if managed.caption {
        tags.push("dc:description");
    }
    if managed.headline {
        tags.push("photoshop:Headline");
    }
    if managed.creator {
        tags.push("dc:creator");
    }
    if managed.copyright {
        tags.push("dc:rights");
    }
    tags
}

fn merge_acr_metadata(
    existing: &str,
    meta: &XmpMetadata,
    write_label: bool,
    managed: ManagedFields,
) -> Option<String> {
    let (open_start, _) = find_acr_settings_block_open(existing)?;
    let (_, block_end) = find_acr_settings_block_range(existing)?;

    // reject 用 -1（Lightroom 惯例）；与 `build_our_description` 同一口径。
    let rating: i32 = if meta.rejected {
        -1
    } else {
        meta.rating.min(5) as i32
    };

    let mut remove_tags: Vec<&str> = vec!["xmp:Rating"];
    let mut body = String::new();
    body.push_str(&format!("      <xmp:Rating>{}</xmp:Rating>\n", rating));

    if write_label && !meta.label.is_empty() {
        let escaped = escape_xml(&meta.label);
        if !escaped.is_empty() {
            remove_tags.push("xmp:Label");
            body.push_str(&format!("      <xmp:Label>{}</xmp:Label>\n", escaped));
        }
    }

    let lens = meta
        .lens_model
        .as_deref()
        .map(|l| escape_xml(l.trim()))
        .filter(|l| !l.is_empty());
    if let Some(ref lens) = lens {
        remove_tags.push("aux:Lens");
        remove_tags.push("aux:LensModel");
        body.push_str(&format!("      <aux:Lens>{}</aux:Lens>\n", lens));
        body.push_str(&format!("      <aux:LensModel>{}</aux:LensModel>\n", lens));
    }

    let focal = meta
        .focal_length
        .as_deref()
        .map(|f| escape_xml(f.trim()))
        .filter(|f| !f.is_empty());
    if let Some(ref focal) = focal {
        remove_tags.push("exif:FocalLength");
        body.push_str(&format!(
            "      <exif:FocalLength>{}</exif:FocalLength>\n",
            focal
        ));
    }

    let aperture = meta
        .aperture
        .as_deref()
        .map(|a| escape_xml(a.trim()))
        .filter(|a| !a.is_empty());
    if let Some(ref aperture) = aperture {
        remove_tags.push("exif:FNumber");
        body.push_str(&format!(
            "      <exif:FNumber>{}</exif:FNumber>\n",
            aperture
        ));
    }

    let (iptc_body, uses_dc, uses_photoshop) = format_iptc_and_urgency_tags(meta, managed);
    let managed_tags = managed_tag_names(managed);
    for t in &managed_tags {
        remove_tags.push(t);
    }
    body.push_str(&iptc_body);

    let orientation = meta.orientation.filter(|&v| (1..=8).contains(&v));
    if let Some(orientation) = orientation {
        remove_tags.push("tiff:Orientation");
        body.push_str(&format!(
            "      <tiff:Orientation>{}</tiff:Orientation>\n",
            orientation
        ));
    }

    let cleaned = remove_elements_in_range(existing, open_start, block_end, &remove_tags);

    let (start, open_end) = find_acr_settings_block_open(&cleaned)?;
    let mut open_tag = cleaned[start..open_end].to_string();
    if managed.urgency {
        open_tag = remove_attribute(&open_tag, "photoshop:Urgency");
    }
    if managed.headline {
        open_tag = remove_attribute(&open_tag, "photoshop:Headline");
    }

    // 若 ACR 开标签上原有 tiff:Orientation="..." 属性，写入新方向时同步清除旧属性避免双值冲突。
    if orientation.is_some() {
        if let Some(attr_start) = open_tag.find("tiff:Orientation=\"") {
            let val_start = attr_start + "tiff:Orientation=\"".len();
            if let Some(val_end_rel) = open_tag[val_start..].find('"') {
                let attr_end = val_start + val_end_rel + 1;
                open_tag = format!("{}{}", &open_tag[..attr_start], &open_tag[attr_end..]);
            }
        }
    }

    // 补齐元素用到的命名空间声明；crs 由 ACR 块自带，不在此列。
    for prefix in ["xmp", "aux", "exif", "tiff"] {
        let used = match prefix {
            "xmp" => true,
            "aux" => lens.is_some(),
            "exif" => focal.is_some() || aperture.is_some(),
            "tiff" => orientation.is_some(),
            _ => false,
        };
        if !used {
            continue;
        }
        let uri = OURS_NAMESPACES
            .iter()
            .find(|(p, _)| *p == prefix)
            .map(|(_, u)| *u)?;
        if !open_tag.contains(&format!("xmlns:{}=\"", prefix)) {
            open_tag = insert_attribute(&open_tag, &format!("xmlns:{}=\"{}\"", prefix, uri));
        }
    }
    if uses_dc && !open_tag.contains("xmlns:dc=\"") {
        open_tag = insert_attribute(&open_tag, &format!("xmlns:dc=\"{}\"", DC_NS_URI));
    }
    if uses_photoshop && !open_tag.contains("xmlns:photoshop=\"") {
        open_tag = insert_attribute(
            &open_tag,
            &format!("xmlns:photoshop=\"{}\"", PHOTOSHOP_NS_URI),
        );
    }

    let mut out = String::with_capacity(cleaned.len() + open_tag.len() + body.len());
    out.push_str(&cleaned[..start]);
    out.push_str(&open_tag);
    out.push_str(&body);
    out.push_str(&cleaned[open_end..]);
    Some(out)
}

/// 删除文档里的本方 `rdf:Description` 块；找不到则原样返回。
///
/// ACR 块存在时，评级/色标/镜头已并入 ACR 主块（见 `merge_acr_metadata`），
/// 独立 App 块不再保留：留着它既是 ACR 回写删除的对象，也可能让读侧
/// 元素优先读到陈旧副本。
fn remove_our_block(doc: &str) -> String {
    let Some((start, end)) = find_our_block_range(doc) else {
        return doc.to_string();
    };
    // 去掉块前整行的缩进，避免删除后留下空白行。
    let line_start = doc[..start].rfind('\n').map(|i| i + 1).unwrap_or(0);
    let ws_len = doc[line_start..start]
        .trim_matches(|c| c == ' ' || c == '\t')
        .len();
    let cut = line_start + (doc[line_start..start].len() - ws_len);
    format!("{}{}", &doc[..cut], &doc[end..])
}

fn xmlns_declarations_with_extras(uses_dc: bool, uses_photoshop: bool) -> String {
    if !uses_dc && !uses_photoshop {
        return xmlns_declarations();
    }
    let mut extra: Vec<(&str, &str)> = OURS_NAMESPACES.to_vec();
    if uses_dc {
        extra.push(("dc", DC_NS_URI));
    }
    if uses_photoshop {
        extra.push(("photoshop", PHOTOSHOP_NS_URI));
    }
    let total = extra.len();
    extra
        .iter()
        .enumerate()
        .map(|(i, (prefix, uri))| {
            let closer = if i + 1 == total { ">\n" } else { "\n" };
            format!("        xmlns:{}=\"{}\"{}", prefix, uri, closer)
        })
        .collect()
}

/// 构造本方 `rdf:Description` 块文本（与历史写出的字节完全一致）。
///
/// `write_label = false` 用于「本方块之外已经有一份 `xmp:Label`」的情形：
/// `xmp:Label` 是单值属性，两边各写一份等于同一属性两个值，读谁取决于实现细节。
fn build_our_description(
    meta: &XmpMetadata,
    write_label: bool,
    acr_settings: bool,
    managed: ManagedFields,
) -> String {
    // reject 用 -1（Lightroom 惯例）；LUMEN RAW 与 Lightroom 都按此读回
    let rating: i32 = if meta.rejected {
        -1
    } else {
        meta.rating.min(5) as i32
    };

    let label_tag = if write_label && !meta.label.is_empty() {
        let escaped = escape_xml(&meta.label);
        if !escaped.is_empty() {
            format!("      <xmp:Label>{}</xmp:Label>\n", escaped)
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let lens_tag = if let Some(lens) = &meta.lens_model {
        let escaped = escape_xml(lens.trim());
        if !escaped.is_empty() {
            format!(
                "      <aux:Lens>{}</aux:Lens>\n      <aux:LensModel>{}</aux:LensModel>\n",
                escaped, escaped
            )
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let focal_tag = if let Some(focal) = &meta.focal_length {
        let escaped = escape_xml(focal.trim());
        if !escaped.is_empty() {
            format!("      <exif:FocalLength>{}</exif:FocalLength>\n", escaped)
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let aperture_tag = if let Some(aperture) = &meta.aperture {
        let escaped = escape_xml(aperture.trim());
        if !escaped.is_empty() {
            format!("      <exif:FNumber>{}</exif:FNumber>\n", escaped)
        } else {
            String::new()
        }
    } else {
        String::new()
    };

    let mut crs_tags = String::new();
    if !acr_settings {
        if let Some(exp) = meta.exposure {
            crs_tags.push_str(&format!(
                "      <crs:Exposure2012>{:+.2}</crs:Exposure2012>\n",
                exp
            ));
        }
        if let Some(hl) = meta.highlights {
            crs_tags.push_str(&format!(
                "      <crs:Highlights2012>{:+.0}</crs:Highlights2012>\n",
                hl
            ));
        }
        if let Some(sh) = meta.shadows {
            crs_tags.push_str(&format!(
                "      <crs:Shadows2012>{:+.0}</crs:Shadows2012>\n",
                sh
            ));
        }
        if let Some(temp) = meta.temperature {
            // Temperature2012 = ±100 相对偏移（与调色滑杆、lumen adjustments 同单位）。
            // 旧代码写 crs:Temperature，那是**绝对 Kelvin**：+30 会被 Lightroom 读成 30K。
            crs_tags.push_str(&format!(
                "      <crs:Temperature2012>{:+.0}</crs:Temperature2012>
",
                temp.clamp(-100.0, 100.0)
            ));
        }
        if let Some(tint) = meta.tint {
            crs_tags.push_str(&format!("      <crs:Tint>{:+.0}</crs:Tint>\n", tint));
        }
        if let Some(ct) = meta.contrast {
            crs_tags.push_str(&format!(
                "      <crs:Contrast2012>{:+.0}</crs:Contrast2012>\n",
                ct
            ));
        }
    }

    let (iptc_tags, uses_dc, uses_photoshop) = format_iptc_and_urgency_tags(meta, managed);
    let orientation_tag =
        if let Some(orientation) = meta.orientation.filter(|&v| (1..=8).contains(&v)) {
            format!(
                "      <tiff:Orientation>{}</tiff:Orientation>\n",
                orientation
            )
        } else {
            String::new()
        };

    format!(
        "\x20   <rdf:Description rdf:about=\"\"\n\
        {}\x20     <xmp:Rating>{}</xmp:Rating>\n\
        {}{}{}{}{}{}{}\
        \x20   </rdf:Description>\n",
        xmlns_declarations_with_extras(uses_dc, uses_photoshop),
        rating,
        label_tag,
        lens_tag,
        focal_tag,
        aperture_tag,
        orientation_tag,
        crs_tags,
        iptc_tags
    )
}

/// 无旧文件/不可合并时的完整模板（与历史输出逐字节一致）。
fn build_fresh_document(meta: &XmpMetadata, write_label: bool, managed: ManagedFields) -> String {
    format!(
        "<?xpacket begin=\"\u{feff}\" id=\"{}\"?>\n\
        <x:xmpmeta xmlns:x=\"adobe:ns:meta/\" x:xmptk=\"GalleryCulling\">\n\
        \x20 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
        {}\
        \x20 </rdf:RDF>\n\
        </x:xmpmeta>\n\
        <?xpacket end=\"w\"?>\n",
        XPACKET_UUID,
        build_our_description(meta, write_label, false, managed)
    )
}

/// 判断一个 `rdf:Description` 块是否本方写出（判定规则见 `splice_our_block`）。
fn is_our_description(desc: &str) -> bool {
    let ns_at = |i: usize| -> Option<usize> {
        let (prefix, uri) = OURS_NAMESPACES[i];
        desc.find(&format!("xmlns:{}=\"{}\"", prefix, uri))
    };
    let xmp = ns_at(0);
    let aux = ns_at(1);
    let exif = ns_at(2);
    let crs = ns_at(3);
    let tiff = ns_at(4);
    let has_foreign = FOREIGN_NS_PREFIXES.iter().any(|p| desc.contains(p));
    // 本方 4/5 命名空间模板按需追加 dc/photoshop（IPTC / Urgency），其余前缀仍判第三方块。
    let has_strictly_foreign = FOREIGN_NS_PREFIXES
        .iter()
        .filter(|&&p| p != "xmlns:dc=" && p != "xmlns:photoshop=")
        .any(|p| desc.contains(p));

    match (xmp, aux, exif, crs, tiff) {
        // 当前模板：xmp → aux → exif → crs → tiff（可按需附带 dc/photoshop）
        (Some(a), Some(b), Some(c), Some(d), Some(e)) => {
            a < b && b < c && c < d && d < e && !has_strictly_foreign
        }
        // 旧模板（tiff 尚未引入）：xmp → aux → exif → crs（可按需附带 dc/photoshop）
        (Some(a), Some(b), Some(c), Some(d), None) => {
            a < b && b < c && c < d && !has_strictly_foreign
        }
        // 更早模板（crs 尚未引入）：xmp → aux → exif，且不得夹带第三方命名空间
        (Some(a), Some(b), Some(c), None, None) => a < b && b < c && !has_foreign,
        // 命名空间齐全但顺序不符，或缺少中间某个 → 一律当第三方，追加而非替换
        _ => false,
    }
}

/// 本方 `rdf:Description` 块的字节区间。找不到 → None。
fn find_our_block_range(existing: &str) -> Option<(usize, usize)> {
    let mut cursor = 0usize;
    while let Some(rel) = existing[cursor..].find("<rdf:Description") {
        let start = cursor + rel;
        let close_rel = existing[start..].find("</rdf:Description>")?;
        let end = start + close_rel + "</rdf:Description>".len();
        if is_our_description(&existing[start..end]) {
            return Some((start, end));
        }
        cursor = end;
    }
    None
}

/// `xmp:Label` 的一次出现。既支持元素形式，也支持属性形式。
#[derive(Debug, Clone, Copy)]
struct LabelOccurrence {
    /// 整个元素/属性的区间（清除时删这一段）。
    start: usize,
    end: usize,
    /// 值本身的区间（改值时只换这一段）。
    value_start: usize,
    value_end: usize,
}

/// 找出文档里所有的 `xmp:Label` 出现位置。
///
/// 刻意不做完整 XML 解析：本模块的读写都基于字符串拼接，引入解析器会让「写出的
/// 字节与历史一致」这条不变量无法保证（见 `xmlns_declarations` 的注释）。
fn find_label_occurrences(doc: &str) -> Vec<LabelOccurrence> {
    let mut out = Vec::new();
    const OPEN: &str = "<xmp:Label>";
    const CLOSE: &str = "</xmp:Label>";
    const ATTR: &str = "xmp:Label=\"";

    // 元素形式
    let mut cursor = 0usize;
    while let Some(rel) = doc[cursor..].find(OPEN) {
        let start = cursor + rel;
        let value_start = start + OPEN.len();
        let Some(close_rel) = doc[value_start..].find(CLOSE) else {
            break;
        };
        let value_end = value_start + close_rel;
        out.push(LabelOccurrence {
            start,
            end: value_end + CLOSE.len(),
            value_start,
            value_end,
        });
        cursor = value_end + CLOSE.len();
    }

    // 属性形式（`xmp:Label="Red"`）：`<xmp:Label>` 不含 `="`，两种形式不会互相误匹配
    let mut cursor = 0usize;
    while let Some(rel) = doc[cursor..].find(ATTR) {
        let attr_start = cursor + rel;
        let value_start = attr_start + ATTR.len();
        let Some(close_rel) = doc[value_start..].find('"') else {
            break;
        };
        let value_end = value_start + close_rel;
        out.push(LabelOccurrence {
            start: attr_start,
            end: value_end + 1,
            value_start,
            value_end,
        });
        cursor = value_end + 1;
    }

    out.sort_by_key(|o| o.start);
    out
}

/// 本方方块之外的第一处 `xmp:Label`。
fn label_outside(doc: &str, our: Option<(usize, usize)>) -> Option<LabelOccurrence> {
    find_label_occurrences(doc)
        .into_iter()
        .find(|o| match our {
            Some((start, end)) => o.start < start || o.end > end,
            None => true,
        })
}

/// 把某一处色标改成 `value`；`value` 为空则整段删除。
fn patch_label(doc: &str, occ: &LabelOccurrence, value: &str) -> String {
    let escaped = escape_xml(value);
    let mut out = String::with_capacity(doc.len() + escaped.len());
    out.push_str(&doc[..occ.start]);
    if !escaped.is_empty() {
        out.push_str(&doc[occ.start..occ.value_start]);
        out.push_str(&escaped);
        out.push_str(&doc[occ.value_end..occ.end]);
    }
    out.push_str(&doc[occ.end..]);
    out
}

/// 在既有文档里原地替换本方 `rdf:Description` 块；找不到本方块则 None。
///
/// 归属判定基于 xmlns 声明（而非标签名）——第三方也可能写 `xmp:Rating`，
/// 那时必须**不动**它的块。
fn splice_our_block(existing: &str, our_block: &str) -> Option<String> {
    // 文档里通常有多个 rdf:Description（Lightroom 会写好几个），
    // 必须逐个判断归属，**只**替换本方那一个。归属规则见 `is_our_description`。
    let (start, end) = find_our_block_range(existing)?;
    let mut out = String::with_capacity(existing.len() + our_block.len());
    out.push_str(&existing[..start]);
    out.push_str(our_block);
    out.push_str(&existing[end..]);
    Some(out)
}



/// 写 XMP：**保留第三方命名空间**，只替换本方拥有的块。
///
/// - 无旧文件，或旧文件里找不到本方块（如 Lightroom 写的侧边栏）→ 追加本方块，
///   原文档逐字节保留；
/// - 旧文件含本方块 → 原地替换该块，其余字节不变。
pub(crate) fn write_xmp_preserving(image_path: &Path, meta: &XmpMetadata) -> Result<PathBuf, String> {
    let existing = fs::read_to_string(get_xmp_path(image_path)).ok();
    write_meta_with_existing(
        image_path,
        meta,
        existing.as_deref(),
        ManagedFields::default(),
    )
}

/// `write_xmp_preserving` 的实际实现：允许调用方传入**已读出的文档**。
///
/// 色标写入需要先就地改掉外部方块里的那唯一一份，再拼本方块 —— 拆成"先写盘、
/// 再读回、再写盘"会多一次落盘，也会在中间态留下两个色标。
fn write_meta_with_existing(
    image_path: &Path,
    meta: &XmpMetadata,
    existing: Option<&str>,
    explicit_managed: ManagedFields,
) -> Result<PathBuf, String> {
    let xmp_path = get_xmp_path(image_path);
    let managed = effective_managed_for_existing(existing, explicit_managed);
    // `xmp:Label` 是单值属性：本方块之外已经有一份时，本方块不再写。
    // 否则同一文件里出现两个色标，Lightroom / Bridge 取哪个取决于实现细节。
    let write_label = existing
        .map(|doc| label_outside(doc, find_our_block_range(doc)).is_none())
        .unwrap_or(true);
    let acr_settings = existing.is_some_and(|doc| find_acr_settings_block_open(doc).is_some());
    let our_block = build_our_description(meta, write_label, acr_settings, managed);

    let merged = match existing {
        Some(doc) => {
            // ACR 块存在时，4 个相对参数 + 私有 temp/tint 必须并进 ACR 自己的
            // Description；本方块不再写这些 crs 字段，避免第二个 Description 被 ACR 忽略。
            let doc = if acr_settings {
                let doc = merge_acr_tone(doc, meta)
                    .ok_or_else(|| "已定位 ACR settings 块但合并失败".to_string())?;
                // 评级/色标/镜头/焦距/光圈/IPTC 一并并入 ACR 主块（issue #209 R1），
                // 再删除独立 App 块：ACR 回写会删掉第二块，留着它只会丢字段。
                let doc = merge_acr_metadata(&doc, meta, write_label, managed)
                    .ok_or_else(|| "已定位 ACR settings 块但元数据合并失败".to_string())?;
                remove_our_block(&doc)
            } else {
                let cleaned_doc =
                    strip_managed_tags_outside_our_block(doc, &managed_tag_names(explicit_managed));
                match splice_our_block(&cleaned_doc, &our_block) {
                    Some(spliced) => spliced,
                    // 畸形文档：拒写并把原因往上传，绝不降级成"重建空模板"。
                    None => append_our_block(&cleaned_doc, &our_block)?,
                }
            };
            doc
        }
        None => build_fresh_document(meta, write_label, managed),
    };

    // 原子写：写同目录临时文件 → rename 覆盖最终名。
    // 直接 `fs::write(xmp_path, …)` 是「截断后写」，并发调用会让两个写入交错，
    // 产出被截断/半写的侧边栏。rename 是原子的：读者要么看到旧内容、要么看到
    // 完整新内容，永不会看到半个文件。
    // 临时名用 `.xmp.tmp<pid>_<seq>` 后缀：既不会被 `get_xmp_path`（`with_extension("xmp")`）
    // 或 `check_sidecar_exists`（查 `.xmp`/`.acr`）误认成照片 sidecar，也不会在多线程
    // 并发时互相覆盖。
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = xmp_path.with_extension(format!("xmp.tmp{}_{}", std::process::id(), seq));
    if let Err(e) = fs::write(&tmp, &merged) {
        let _ = fs::remove_file(&tmp); // 尽力清理残留
        return Err(format!("写入 XMP 失败 ({}): {}", xmp_path.display(), e));
    }
    if let Err(e) = fs::rename(&tmp, &xmp_path) {
        let _ = fs::remove_file(&tmp); // 尽力清理残留
        return Err(format!("写入 XMP 失败 ({}): {}", xmp_path.display(), e));
    }
    Ok(xmp_path)
}

/// 把本方块插到已有 `rdf:RDF` 的最后一个 Description 之后（Lightroom 风格文档）。
///
/// 找不到 `</rdf:RDF>` 说明文件畸形（被截断或被别的工具写坏）。此时**必须报错拒写**：
/// 任何"重建模板"的兜底都会连同调用方已读出的 meta 一起丢弃，把用户已有的
/// 镜头/调色/第三方命名空间整体替换成空模板，且静默返回成功。
fn append_our_block(existing: &str, our_block: &str) -> Result<String, String> {
    let pos = existing.find("</rdf:RDF>").ok_or_else(|| {
        "malformed XMP: 未找到 </rdf:RDF> 闭合标记，拒绝改写（否则会清空整份元数据）"
            .to_string()
    })?;
    let mut out = String::with_capacity(existing.len() + our_block.len());
    out.push_str(&existing[..pos]);
    out.push_str(our_block);
    out.push_str(&existing[pos..]);
    Ok(out)
}

/// read-modify-write 骨架的「read」一半：定位侧边栏 + 读回现状。
///
/// 读不到就用默认值（不是错误）：宿主可以对一张没有侧边栏的照片首次评级，
/// 那时它就是「从零开始写」。
///
/// 另一半的 `write_xmp_preserving` 保持显式调用，不做 `modify_xmp(image, f)`
/// 这类闭包式封装 —— 三处调用的写入时机各不相同（`write_xmp` 的 reject 分支要
/// 中途提前返回另走分支），套进闭包只会把控制流藏起来。
fn read_sidecar(image_path: &Path) -> (PathBuf, XmpMetadata) {
    let xmp_path = get_xmp_path(image_path);
    let meta = read_xmp_full(&xmp_path).unwrap_or_default();
    // 这里**不再**清空"非 Green"的色标。
    //
    // 旧实现清掉它们，是因为 `read_xmp_full` 读的是整份文档：把 Lightroom 方块里
    // 的 `Blue` 原样写进本方块，会在同一文件里造出两个 `xmp:Label`（单值属性）。
    // 现在去重落在写入层（`write_meta_with_existing`：本方块外已有色标时本方块
    // 不写），所以读侧可以如实返回文档里那唯一一份色标，不必靠"猜归属"。
    (xmp_path, meta)
}

/// 撤销前的一致性检查：读回一张照片在 XMP 里的（星级, 是否淘汰, 色标）。
///
/// 只读侧边栏，不碰本地旗标存储 —— 旗标是我们独占写的文件，外部工具改不到它，
/// 真正会被别的程序动过的只有 `xmp:Rating` 与 `xmp:Label`。
///
/// 语义与 `write_xmp` 的入参一一对应，所以调用方可以拿「上次写入的意图」直接比对。
pub(crate) fn read_disk_state(image_path: &Path) -> (u8, bool, String) {
    let (_, meta) = read_sidecar(image_path);
    (meta.rating, meta.rejected, meta.label)
}

/// 写入非破坏性方向覆写 `tiff:Orientation`（1..=8），保留所有既有 XMP / ACR 字段。
pub fn write_orientation(image_path: &Path, orientation: u32) -> Result<PathBuf, String> {
    if !(1..=8).contains(&orientation) {
        return Err(format!(
            "非法的 EXIF/TIFF 方向值: {}（允许范围 1..=8）",
            orientation
        ));
    }
    let (_, mut meta) = read_sidecar(image_path);
    meta.orientation = Some(orientation);
    write_xmp_preserving(image_path, &meta)
}

/// 写评级、淘汰与色标到 XMP 侧边栏。
///
/// 旗标自 2026-10 起由 `cullstore`（每文件夹 `.gallerycull.json`）独立存储，
/// 理由见 `.plan/adr-001-cull-flag-store.md`。`flag` 参数只用来判断淘汰。
///
/// `label` 三态：
/// - `None` —— 不动色标（评级/旗标写入走这条）；
/// - `Some("")` —— 清除色标（两份都不留）；
/// - `Some("Red")` —— 设为该色标（就地改那唯一一份）。
pub(crate) fn write_xmp(
    image_path: &Path,
    rating: u8,
    flag: &str,
    label: Option<&str>,
) -> Result<PathBuf, String> {
    write_xmp_with_config(
        image_path,
        rating,
        flag,
        label,
        &XmpInteropConfig::default(),
    )
}

/// 写评级、淘汰、色标与互操作规则（本地化色标集、`photoshop:Urgency` 双写、Pick XMP 交接）。
pub(crate) fn write_xmp_with_config(
    image_path: &Path,
    rating: u8,
    flag: &str,
    label: Option<&str>,
    config: &XmpInteropConfig,
) -> Result<PathBuf, String> {
    // 先验参再读盘：非法色标不该留下任何副作用（包括"读到一半"的临时文件）。
    let canonical_label = match label {
        Some(l) => Some(validate_label_with_set(l, &config.color_labels)?),
        None => None,
    };

    let xmp_path = get_xmp_path(image_path);
    let mut meta = read_xmp_full_with_config(&xmp_path, config).unwrap_or_default();
    let mut managed = ManagedFields::default();

    // Pick 交接：fallback_rating 仅在 flag=="pick" 且用户未显式打星（rating==0）时写备用星级。
    if flag == "reject" {
        meta.rating = 0;
        meta.rejected = true;
    } else {
        meta.rejected = false;
        if config.pick_handoff_mode == "fallback_rating" && flag == "pick" && rating == 0 {
            meta.rating = config.pick_handoff_rating.clamp(1, 5);
        } else {
            meta.rating = rating;
        }
    }

    // Pick 交接：xmp_keyword 仅增删托管关键词，绝不擦除用户既有无关关键词。
    if config.pick_handoff_mode == "xmp_keyword" {
        let kw = config.pick_handoff_keyword.trim();
        if !kw.is_empty() {
            let kw_lower = kw.to_lowercase();
            if flag == "pick" {
                if !meta
                    .keywords
                    .iter()
                    .any(|k| k.trim().to_lowercase() == kw_lower)
                {
                    meta.keywords.push(kw.to_string());
                    managed.keywords = true;
                }
            } else {
                let before_len = meta.keywords.len();
                meta.keywords
                    .retain(|k| k.trim().to_lowercase() != kw_lower);
                if meta.keywords.len() != before_len {
                    managed.keywords = true;
                }
            }
        }
    }

    let existing = fs::read_to_string(&xmp_path).ok();
    let Some(canonical) = canonical_label else {
        // 不动色标：保持已有标签映射写入（仅在启用 urgency 且之前读到 canonical 时保持一致）。
        if !meta.label.is_empty() {
            if let Some(xmp_str) = config.color_labels.canonical_to_xmp(&meta.label) {
                meta.label = xmp_str.to_string();
            }
        }
        return write_meta_with_existing(image_path, &meta, existing.as_deref(), managed);
    };

    let xmp_label_str = if canonical.is_empty() {
        ""
    } else {
        config
            .color_labels
            .canonical_to_xmp(canonical)
            .unwrap_or(canonical)
    };

    if config.urgency_dual_sync {
        meta.urgency = canonical_to_urgency(canonical);
        managed.urgency = true;
    }

    // 设值/清除：文档里若已有色标（通常在 Lightroom 自己的方块里），就地改那一份。
    // 本方块稍后会被整体重建，它原来那份自然消失，不会留下第二份。
    let patched = existing.as_ref().and_then(|doc| {
        let our = find_our_block_range(doc);
        label_outside(doc, our).map(|occ| patch_label(doc, &occ, xmp_label_str))
    });
    meta.label = xmp_label_str.to_string();
    let doc = patched.or(existing);
    write_meta_with_existing(image_path, &meta, doc.as_deref(), managed)
}

/// Update tone adjustments in XMP sidecar, preserving rating, label, and lens info
pub fn update_xmp_tone(
    image_path: &Path,
    exposure: Option<f32>,
    highlights: Option<f32>,
    shadows: Option<f32>,
    temperature: Option<f32>,
    tint: Option<f32>,
    contrast: Option<f32>,
) -> Result<PathBuf, String> {
    let (_xmp_path, mut meta) = read_sidecar(image_path);
    meta.exposure = exposure;
    meta.highlights = highlights;
    meta.shadows = shadows;
    meta.temperature = temperature;
    meta.tint = tint;
    meta.contrast = contrast;
    write_xmp_preserving(image_path, &meta)
}

/// Update lens metadata (lens model, focal length, aperture) in XMP, preserving rating & flag,
/// and return both the written sidecar path and the updated metadata so batch callers avoid
/// re-reading the file from disk.
pub(crate) fn update_xmp_metadata_returning(
    image_path: &Path,
    lens_model: Option<&str>,
    focal_length: Option<&str>,
    aperture: Option<&str>,
) -> Result<(PathBuf, XmpMetadata), String> {
    update_xmp_metadata_with_iptc_returning(
        image_path,
        lens_model,
        focal_length,
        aperture,
        None,
        &XmpInteropConfig::default(),
    )
}

/// Update lens metadata and/or IPTC fields in XMP, preserving rating, flag, label,
/// untouched IPTC fields, and ACR `crs:*` develop blocks.
pub(crate) fn update_xmp_metadata_with_iptc_returning(
    image_path: &Path,
    lens_model: Option<&str>,
    focal_length: Option<&str>,
    aperture: Option<&str>,
    iptc: Option<&IptcPatch>,
    config: &XmpInteropConfig,
) -> Result<(PathBuf, XmpMetadata), String> {
    let xmp_path = get_xmp_path(image_path);
    let existing = fs::read_to_string(&xmp_path).ok();
    let mut meta = read_xmp_full_with_config(&xmp_path, config).unwrap_or_default();
    if let Some(l) = lens_model {
        meta.lens_model = Some(l.to_string());
    }
    if let Some(f) = focal_length {
        meta.focal_length = Some(f.to_string());
    }
    if let Some(a) = aperture {
        meta.aperture = Some(a.to_string());
    }

    let mut managed = ManagedFields::default();
    if let Some(patch) = iptc {
        if let Some(ref new_keywords) = patch.keywords {
            managed.keywords = true;
            meta.keywords = match patch.keyword_merge_mode {
                KeywordMergeMode::Append => {
                    let mut combined = meta.keywords.clone();
                    combined.extend(new_keywords.iter().cloned());
                    dedupe_keywords(combined)
                }
                KeywordMergeMode::Replace => dedupe_keywords(new_keywords.clone()),
            };
        }
        if let Some(ref caption) = patch.caption {
            managed.caption = true;
            let trimmed = caption.trim();
            meta.caption = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
        if let Some(ref headline) = patch.headline {
            managed.headline = true;
            let trimmed = headline.trim();
            meta.headline = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
        if let Some(ref creator) = patch.creator {
            managed.creator = true;
            let trimmed = creator.trim();
            meta.creator = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
        if let Some(ref copyright) = patch.copyright {
            managed.copyright = true;
            let trimmed = copyright.trim();
            meta.copyright = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            };
        }
    }

    // 写盘时将 canonical label 映回当前色标集字符串，返回给调用方前再保留 canonical 语义。
    let canonical_label = meta.label.clone();
    if !meta.label.is_empty() {
        if let Some(xmp_str) = config.color_labels.canonical_to_xmp(&meta.label) {
            meta.label = xmp_str.to_string();
        }
    }
    let written = write_meta_with_existing(image_path, &meta, existing.as_deref(), managed)?;
    meta.label = canonical_label;
    Ok((written, meta))
}

/// Update lens metadata (lens model, focal length, aperture) in XMP, preserving rating & flag
#[cfg(test)]
pub(crate) fn update_xmp_metadata(
    image_path: &Path,
    lens_model: Option<&str>,
    focal_length: Option<&str>,
    aperture: Option<&str>,
) -> Result<PathBuf, String> {
    update_xmp_metadata_returning(image_path, lens_model, focal_length, aperture)
        .map(|(path, _)| path)
}

/// 旧约定：`xmp:Label` → flag。**只用于读历史文件**。
///
/// 2026-10 之前本应用借 `Label` 存旗标（`Green`=pick、`Red`=reject）。新写入已改由
/// `cullstore` 承担，这里保留只为不让老文件里的标记凭空消失；一旦该照片在本地
/// store 里有条目，条目即覆盖本函数的结果。
pub(crate) fn legacy_flag_from_label(label: &str) -> &'static str {
    match label {
        "Green" => "pick",
        "Red" => "reject",
        _ => "none",
    }
}

/// XMP → flag 的兼容映射（**不看**本地 store）。
///
/// - `Rating = -1` → reject（Lightroom / LUMEN RAW 通用约定）
/// - `Label = Green/Red` → 旧约定
///
/// 界面旗标的唯一真值是 `cullstore::resolve_flag`（store 优先、`-1` 最高优先）。
/// 这里只给同步游标、诊断这类"只认 XMP"的场合用。
pub(crate) fn flag_from_xmp(meta: &XmpMetadata) -> String {
    if meta.rejected {
        return "reject".to_string();
    }
    legacy_flag_from_label(&meta.label).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    // ---------------------------------------------------------------------
    // BE-01：reject 不得清空本方块里已有的镜头与调色元数据
    //
    // 缺陷：write_xmp 的 reject 分支读了 meta（含 lens/tone），却调用
    // write_xmp_rating_minus_one，后者构造全新的 XmpMetadata::default()
    // 空壳，于是每次 reject 都静默清空用户已写好的镜头型号与调色参数。
    // ---------------------------------------------------------------------
    #[test]
    fn rejecting_a_toned_photo_preserves_lens_and_tone() {
        let img =
            std::env::temp_dir().join(format!("xmp_reject_keeps_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);

        // 先写一张"调过色、有镜头信息"的侧边栏
        let seeded = XmpMetadata {
            acr_edited: false,
            rating: 4,
            label: String::new(),
            rejected: false,
            lens_model: Some("RF 24-70mm F2.8".into()),
            focal_length: Some("50mm".into()),
            aperture: Some("f/2.8".into()),
            exposure: Some(0.65),
            highlights: Some(-20.0),
            shadows: Some(15.0),
            temperature: Some(8.0),
            tint: Some(-3.0),
            contrast: Some(12.0),
            ..Default::default()
        };
        write_xmp_preserving(&img, &seeded).expect("预置侧边栏应成功");

        // 对它执行 reject —— 修复前 lens/tone 会被清空
        write_xmp(&img, 0, "reject", None).expect("reject 应成功");

        let after = read_xmp_full(&xmp).expect("侧边栏应仍可读");
        assert!(after.rejected, "reject 状态未落盘");
        assert_eq!(after.rating, 0, "reject 后本方星级应为 0");
        // 关键断言：镜头与调色必须完好
        assert_eq!(
            after.lens_model.as_deref(),
            Some("RF 24-70mm F2.8"),
            "reject 清空了镜头型号（数据丢失）"
        );
        assert_eq!(after.focal_length.as_deref(), Some("50mm"), "reject 清空了焦距");
        assert_eq!(after.aperture.as_deref(), Some("f/2.8"), "reject 清空了光圈");
        assert_eq!(after.exposure, Some(0.65), "reject 清空了曝光");
        assert_eq!(after.highlights, Some(-20.0), "reject 清空了高光");
        assert_eq!(after.shadows, Some(15.0), "reject 清空了阴影");
        assert_eq!(after.temperature, Some(8.0), "reject 清空了色温");
        assert_eq!(after.tint, Some(-3.0), "reject 清空了色调");
        assert_eq!(after.contrast, Some(12.0), "reject 清空了对比度");

        let _ = fs::remove_file(&xmp);
    }

    // ---------------------------------------------------------------------
    // BE-02：畸形 XMP（缺 </rdf:RDF>）必须报错拒写，而不是清空覆盖
    //
    // 缺陷：append_our_block 找不到 </rdf:RDF> 时静默回退到
    // build_fresh_document(&XmpMetadata::default())，**连调用方已读出的 meta
    // 也一并丢弃**，把整个文件替换成空模板并返回 Ok。
    // ---------------------------------------------------------------------
    #[test]
    fn malformed_xmp_refuses_to_overwrite_and_leaves_bytes_untouched() {
        let img = std::env::temp_dir().join(format!("xmp_malformed_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);

        // 有 <rdf:RDF> 但没有 </rdf:RDF>（截断/被别的工具写坏），内含镜头信息
        let malformed = r#"<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:aux="http://ns.adobe.com/exif/1.0/aux/">
   <aux:Lens>RF 24-70mm F2.8</aux:Lens>
  </rdf:Description>
"#;
        fs::write(&xmp, malformed).unwrap();
        let before = fs::read(&xmp).unwrap();

        let meta = XmpMetadata {
            rating: 5,
            label: "Green".into(),
            ..Default::default()
        };
        let result = write_xmp_preserving(&img, &meta);

        assert!(
            result.is_err(),
            "畸形 XMP 必须拒写（返回 Err），修复前会静默覆盖为空模板"
        );
        assert_eq!(
            fs::read(&xmp).unwrap(),
            before,
            "拒写后原文件字节必须完全不变"
        );

        let _ = fs::remove_file(&xmp);
    }

    /// 模拟 Lightroom 写出的侧边栏（lr:/dc:/GPS + 本方块共存）
    fn lightroom_sidecar() -> String {
        r#"<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:lr="http://ns.adobe.com/lightroom/1.0/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/">
   <lr:hierarchicalSubject>
    <rdf:Bag><rdf:li>Trips|Alps</rdf:li></rdf:Bag>
   </lr:hierarchicalSubject>
   <dc:subject><rdf:Bag><rdf:li>landscape</rdf:li></rdf:Bag></dc:subject>
   <exif:GPSLatitude>46,34.5N</exif:GPSLatitude>
  </rdf:Description>
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:aux="http://ns.adobe.com/exif/1.0/aux/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">
   <xmp:Rating>3</xmp:Rating>
   <crs:Contrast2012>+10</crs:Contrast2012>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
"#
        .to_string()
    }

    /// 一份"Lightroom 写的"侧边栏：色标在它自己的方块里，不属于本应用。
    fn foreign_label_sidecar(label: &str) -> String {
        format!(
            "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
             <x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n\
             \x20 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
             \x20  <rdf:Description rdf:about=\"\"\n\
             \x20    xmlns:lr=\"http://ns.adobe.com/lightroom/1.0/\"\n\
             \x20    xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\">\n\
             \x20   <xmp:Label>{}</xmp:Label>\n\
             \x20  </rdf:Description>\n\
             \x20 </rdf:RDF>\n\
             </x:xmpmeta>\n",
            label
        )
    }

    #[test]
    fn write_preserves_lightroom_namespaces() {
        let img = std::env::temp_dir().join(format!("xmp_keep_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(&xmp, lightroom_sidecar()).unwrap();

        let meta = XmpMetadata {
            rating: 5,
            label: "Green".into(),
            ..Default::default()
        };
        write_xmp_preserving(&img, &meta).expect("写应成功");
        let after = fs::read_to_string(&xmp).unwrap();

        // 第三方标签必须存活
        assert!(
            after.contains("lr:hierarchicalSubject"),
            "lr: 层级关键词被摧毁"
        );
        assert!(after.contains("Trips|Alps"), "关键词内容被摧毁");
        assert!(after.contains("dc:subject"), "dc:subject 被摧毁");
        assert!(after.contains("landscape"), "dc 关键词内容被摧毁");
        assert!(after.contains("exif:GPSLatitude"), "GPS 被摧毁");
        // 本方块被更新
        assert!(after.contains("<xmp:Rating>5</xmp:Rating>"), "星级未更新");
        assert!(after.contains("<xmp:Label>Green</xmp:Label>"), "色标未写入");
        // xpacket 外壳保留
        assert!(after.contains("<?xpacket"), "xpacket 头丢失");
        assert!(after.contains("<?xpacket end=\"w\"?>"), "xpacket 尾丢失");

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn write_replaces_only_our_block_not_others() {
        let img = std::env::temp_dir().join(format!("xmp_ours_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(&xmp, lightroom_sidecar()).unwrap();

        // 改星级
        write_xmp(&img, 1, "none", None).expect("写应成功");
        let after = fs::read_to_string(&xmp).unwrap();
        assert!(after.contains("<xmp:Rating>1</xmp:Rating>"));
        assert!(
            !after.contains("<xmp:Rating>3</xmp:Rating>"),
            "旧星级应被替换"
        );
        assert!(after.contains("lr:hierarchicalSubject"), "lr: 被摧毁");
        assert!(
            after.contains("<crs:Contrast2012>+10</crs:Contrast2012>"),
            "本方其他标签被误删"
        );

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn write_fresh_document_is_byte_identical_to_legacy() {
        // 无旧文件 → 输出必须与历史模板逐字节一致（不回归 Lightroom 兼容性）
        let img = std::env::temp_dir().join(format!("xmp_fresh_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);

        let meta = XmpMetadata {
            rating: 3,
            label: "Green".into(),
            lens_model: Some("Voigtlander 50mm F2 APO".into()),
            focal_length: Some("50mm".into()),
            aperture: Some("f/2.0".into()),
            exposure: Some(0.65),
            ..Default::default()
        };
        write_xmp_preserving(&img, &meta).unwrap();
        let after = fs::read_to_string(&xmp).unwrap();

        assert!(after.contains(&format!(
            "<?xpacket begin=\"\u{feff}\" id=\"{}\"?>",
            XPACKET_UUID
        )));
        assert!(after.contains("x:xmptk=\"GalleryCulling\""));
        assert!(after.contains("<xmp:Rating>3</xmp:Rating>"));
        assert!(after.contains("<crs:Exposure2012>+0.65</crs:Exposure2012>"));
        // 单个 rdf:Description（本方块）
        assert_eq!(after.matches("<rdf:Description").count(), 1);

        let _ = fs::remove_file(&xmp);
    }

    /// 命名空间声明行之间必须是**真换行**，不能是字面量 `\n`（反斜杠 + n）。
    ///
    /// 回归：BE-05 的 DRY 抽取把 `xmlns_declarations()` 写成
    /// `format!("...\\n")`，`\\n` 在普通字符串字面量里是**反斜杠+n 两个字符**，
    /// 于是四条声明挤进标签内部，产出**解析器拒绝的 XML**（标签内出现非法 `\`）。
    /// 宿主自带的宽松字符串解析器读得回来，所以快照测试与 126 条 Rust 用例
    /// 全绿；只有真实 XMP 消费方（Lightroom / Capture One / Bridge）会拒绝。
    /// 上面的 `write_fresh_document_is_byte_identical_to_legacy` 名字虽叫
    /// byte-identical，实际只做了若干 `contains`，覆盖不到这一条。
    #[test]
    fn namespace_declarations_use_real_newlines_not_literal_backslash_n() {
        let img = std::env::temp_dir().join(format!("xmp_nl_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);

        let meta = XmpMetadata { rating: 2, ..Default::default() };
        write_xmp_preserving(&img, &meta).unwrap();
        let after = fs::read_to_string(&xmp).unwrap();

        // 全文不得出现字面量 \n（反斜杠 + n）
        assert!(
            !after.contains("\\n"),
            "写出的 XMP 含字面量 \\n，XML 非法：\n{}",
            after
        );

        // 四条声明各自以真换行收尾，且保持 xmp -> aux -> exif -> crs 顺序
        for (i, (prefix, uri)) in OURS_NAMESPACES.iter().enumerate() {
            // 末条顺带闭合开标签，故期望 `">\n` 而非 `"\n`
            let closer = if i + 1 == OURS_NAMESPACES.len() { ">\n" } else { "\n" };
            assert!(
                after.contains(&format!("        xmlns:{}=\"{}\"{}", prefix, uri, closer)),
                "namespace 声明结尾异常: xmlns:{}",
                prefix
            );
        }

        // 末条声明必须顺带闭合 `<rdf:Description` 开标签
        let (last_prefix, last_uri) = OURS_NAMESPACES.last().expect("non-empty namespaces");
        assert!(
            after.contains(&format!(
                "        xmlns:{}=\"{}\">\n",
                last_prefix, last_uri
            )),
            "末条 namespace 声明未闭合 <rdf:Description 开标签：\n{}",
            after
        );

        // rdf:Description 开标签必须真的闭合（引号后紧跟换行/空白，而非反斜杠）
        assert!(
            !after.contains("rdf:about=\"\"\\n"),
            "rdf:Description 开标签被字面量 \\n 截断"
        );

        let _ = fs::remove_file(&xmp);
    }

    /// 旧模板侧边栏：只有 xmp → aux → exif 三个命名空间（`crs` 尚未引入时写出的）。
    const LEGACY_XMP: &str = concat!(
        "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n",
        "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\" x:xmptk=\"GalleryCulling\">\n",
        "  <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n",
        "    <rdf:Description rdf:about=\"\"\n",
        "        xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\"\n",
        "        xmlns:aux=\"http://ns.adobe.com/exif/1.0/aux/\"\n",
        "        xmlns:exif=\"http://ns.adobe.com/exif/1.0/\">\n",
        "      <xmp:Rating>1</xmp:Rating>\n",
        "    </rdf:Description>\n",
        "  </rdf:RDF>\n",
        "</x:xmpmeta>\n",
        "<?xpacket end=\"w\"?>\n",
    );

    /// P0-1 回归护栏：淘汰（-1）落盘后，清除/重新打分必须能覆盖它。
    ///
    /// 缺陷：`read_xmp_full` 见到 -1 会置 `rejected`，而 `write_xmp` 非 reject
    /// 分支不清它 → `build_our_description` 永远输出 -1，淘汰状态无法解除。
    #[test]
    fn clearing_a_rejected_photo_writes_zero_not_minus_one() {
        let img = std::env::temp_dir().join(format!("xmp_clear_reject_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);

        write_xmp(&img, 0, "reject", None).expect("写 reject 应成功");
        assert!(fs::read_to_string(&xmp).unwrap().contains("<xmp:Rating>-1</xmp:Rating>"));

        // 按 0 / U 清除 → 必须是 0，不能还是 -1
        write_xmp(&img, 0, "none", None).expect("清除应成功");
        let after = fs::read_to_string(&xmp).unwrap();
        assert!(
            after.contains("<xmp:Rating>0</xmp:Rating>"),
            "淘汰后按 0 必须写 0 而不是 -1: {}",
            after
        );

        // 被淘汰的照片重新打分 → 必须能覆盖 -1
        write_xmp(&img, 5, "none", None).expect("重打分应成功");
        let after = fs::read_to_string(&xmp).unwrap();
        assert!(
            after.contains("<xmp:Rating>5</xmp:Rating>"),
            "淘汰后打 5 星必须能覆盖 -1: {}",
            after
        );

        let _ = fs::remove_file(&xmp);
    }

    /// P0-2 回归护栏：旧模板（3 命名空间）必须被**原地替换**，而不是追加重复块。
    ///
    /// 缺陷：`splice_our_block` 要求 4 个命名空间齐全 → 旧块被判成第三方 →
    /// 每次写入都追加一个 `rdf:Description`，同文件出现两个冲突的 `xmp:Rating`，
    /// 读侧取先出现的那个，用户新打的星级静默回退。
    #[test]
    fn legacy_three_namespace_block_is_replaced_in_place() {
        let img = std::env::temp_dir().join(format!("xmp_legacy_ns_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(&xmp, LEGACY_XMP).unwrap();

        write_xmp(&img, 5, "pick", None).expect("写应成功");
        let after = fs::read_to_string(&xmp).unwrap();

        assert_eq!(
            after.matches("<rdf:Description").count(),
            1,
            "旧模板必须原地替换，不得追加重复块: {}",
            after
        );
        assert_eq!(
            after.matches("<xmp:Rating>").count(),
            1,
            "同文件不得有两个冲突的 xmp:Rating: {}",
            after
        );
        assert!(after.contains("<xmp:Rating>5</xmp:Rating>"), "新值未写入");
        // pick 不再写 Label：旗标已迁到 cullstore，色标字段归还给色标
        assert!(
            !after.contains("<xmp:Label>"),
            "pick 不应再写色标: {}",
            after
        );

        // 再读回来必须是 5（而不是陈旧的 1）
        assert_eq!(read_xmp_full(&xmp).unwrap().rating, 5, "回读必须是新星级");

        let _ = fs::remove_file(&xmp);
    }

    /// P0-2 的护栏之二：放宽到 3 命名空间后，仍不得吞掉第三方块。
    ///
    /// 构造一个"顺序恰好是 xmp→aux→exif、但夹带 lr:/dc:"的块（Lightroom 风格），
    /// 必须判成第三方 → 追加而非替换。
    #[test]
    fn legacy_match_still_refuses_third_party_block() {
        let third_party = concat!(
            "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n",
            "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n",
            "  <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n",
            "    <rdf:Description rdf:about=\"\"\n",
            "        xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\"\n",
            "        xmlns:aux=\"http://ns.adobe.com/exif/1.0/aux/\"\n",
            "        xmlns:exif=\"http://ns.adobe.com/exif/1.0/\"\n",
            "        xmlns:lr=\"http://ns.adobe.com/lightroom/1.0/\"\n",
            "        xmlns:dc=\"http://purl.org/dc/elements/1.1/\">\n",
            "      <xmp:Rating>2</xmp:Rating>\n",
            "      <lr:hierarchicalSubject>keep-me</lr:hierarchicalSubject>\n",
            "    </rdf:Description>\n",
            "  </rdf:RDF>\n",
            "</x:xmpmeta>\n",
            "<?xpacket end=\"w\"?>\n",
        );
        let img = std::env::temp_dir().join(format!("xmp_thirdparty_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(&xmp, third_party).unwrap();

        write_xmp(&img, 4, "none", None).expect("写应成功");
        let after = fs::read_to_string(&xmp).unwrap();

        assert_eq!(
            after.matches("<rdf:Description").count(),
            2,
            "第三方块必须保留（追加而非替换）: {}",
            after
        );
        assert!(
            after.contains("keep-me"),
            "第三方内容不得丢失: {}",
            after
        );

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn reject_writes_minus_one_rating_and_keeps_colour_label() {
        // Lightroom / LUMEN RAW 约定：reject = xmp:Rating -1（而不是 Label=Red）。
        // 色标在 Lightroom 自己的方块里：不得删，也不得复制一份进本方块。
        let img = std::env::temp_dir().join(format!("xmp_reject_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(&xmp, foreign_label_sidecar("Blue")).unwrap();

        write_xmp(&img, 3, "reject", None).expect("写应成功");

        let content = fs::read_to_string(&xmp).unwrap();
        assert!(
            content.contains("<xmp:Rating>-1</xmp:Rating>"),
            "reject 必须写 -1: {}",
            content
        );
        assert!(
            content.contains("<xmp:Label>Blue</xmp:Label>"),
            "淘汰不得删除用户的色标: {}",
            content
        );
        assert_eq!(
            content.matches("<xmp:Label>").count(),
            1,
            "不得在同一文件里造出第二个 xmp:Label: {}",
            content
        );
        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn clearing_flag_keeps_colour_label() {
        // 按 U / 0 清除旗标，同样不得删色标。旧实现走 `_ => String::new()` 直接清空。
        let img = std::env::temp_dir().join(format!("xmp_clear_label_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(&xmp, foreign_label_sidecar("Red")).unwrap();

        write_xmp(&img, 0, "none", None).expect("清除应成功");

        let content = fs::read_to_string(&xmp).unwrap();
        assert!(
            content.contains("<xmp:Label>Red</xmp:Label>"),
            "清除旗标不得删除用户的色标: {}",
            content
        );
        assert!(
            content.contains("<xmp:Rating>0</xmp:Rating>"),
            "评级应归零: {}",
            content
        );
        let _ = fs::remove_file(&xmp);
    }

    /// 旧文件的 pick 只存在本方块的 `Label=Green` 里。改调色/镜头不得把它抹掉 ——
    /// 否则用户没动过旗标，却在改滑杆时静默丢了「留用」。
    #[test]
    fn legacy_green_pick_survives_tone_update() {
        let img = std::env::temp_dir().join(format!("xmp_legacy_green_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);

        // 造一份"旧版本写出的"侧边栏：本方块里带 Label=Green
        write_xmp_preserving(
            &img,
            &XmpMetadata {
                rating: 4,
                label: "Green".into(),
                ..Default::default()
            },
        )
        .expect("预置旧文件应成功");

        update_xmp_tone(&img, Some(0.5), Some(0.0), Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .expect("改调色应成功");

        let content = fs::read_to_string(&xmp).unwrap();
        assert!(
            content.contains("<xmp:Label>Green</xmp:Label>"),
            "改调色不得抹掉旧文件的 pick 标记: {}",
            content
        );
        let meta = read_xmp_full(&xmp).expect("读应成功");
        assert_eq!(flag_from_xmp(&meta), "pick", "旧文件仍须读回 pick");
        assert_eq!(meta.rating, 4);
        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn xmp_writes_temperature2012_not_absolute() {
        // 回归：滑杆是 ±100 相对偏移，却写进 crs:Temperature（Lightroom 当绝对 Kelvin 读，
        // +30 → 30K → 通蓝废片）。正确标签是 crs:Temperature2012（与滑杆/lumen 同单位）。
        let img = std::env::temp_dir().join(format!("xmp_t2012_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);
        update_xmp_tone(
            &img,
            Some(0.0),
            Some(0.0),
            Some(0.0),
            Some(30.0),
            Some(0.0),
            Some(0.0),
        )
        .expect("写调色应成功");
        let content = fs::read_to_string(&xmp).unwrap();
        assert!(
            content.contains("<crs:Temperature2012>+30</crs:Temperature2012>"),
            "必须写 Temperature2012: {}",
            content
        );
        assert!(
            !content.contains("<crs:Temperature>"),
            "不能再写绝对色温 crs:Temperature: {}",
            content
        );
        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn read_prefers_2012_over_legacy_absolute() {
        // 同一份侧边栏里两种标签都在（历史文件被宿主写坏过）：以 2012 为准
        let img = std::env::temp_dir().join(format!("xmp_both_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(
            &xmp,
            r#"<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:aux="http://ns.adobe.com/exif/1.0/aux/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">
   <xmp:Rating>0</xmp:Rating>
   <crs:Temperature>30</crs:Temperature>
   <crs:Temperature2012>-15</crs:Temperature2012>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
"#,
        )
        .unwrap();
        let m = read_xmp_full(&xmp).expect("应可读");
        assert_eq!(m.temperature, Some(-15.0), "2012 优先于旧绝对标签");
        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn legacy_absolute_temperature_does_not_pollute_slider() {
        // 历史宿主写的绝对色温（5350/5500）不能灌进 ±100 的滑杆
        let img = std::env::temp_dir().join(format!("xmp_abs_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(
            &xmp,
            r#"<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:aux="http://ns.adobe.com/exif/1.0/aux/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">
   <xmp:Rating>0</xmp:Rating>
   <crs:Temperature>5350</crs:Temperature>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
"#,
        )
        .unwrap();
        let m = read_xmp_full(&xmp).expect("应可读");
        assert_eq!(
            m.temperature, None,
            "绝对色温不该进滑杆（历史 bug 产物）；None = 滑杆 0"
        );
        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn tone_temperature_roundtrips_within_slider_range() {
        // 写 → 读 闭环：±100 相对偏移必须原样回来
        for t in [-100.0f32, -15.0, 0.0, 30.0, 100.0] {
            let img = std::env::temp_dir().join(format!(
                "xmp_trt_{}_{}.jpg",
                std::process::id(),
                t.to_string().replace('.', "_")
            ));
            let xmp = get_xmp_path(&img);
            let _ = fs::remove_file(&xmp);
            update_xmp_tone(
                &img,
                Some(0.0),
                Some(0.0),
                Some(0.0),
                Some(t),
                Some(0.0),
                Some(0.0),
            )
            .unwrap();
            let back = read_xmp_full(&xmp).expect("应可读");
            assert_eq!(back.temperature, Some(t), "temperature 闭环失败: {}", t);
            let _ = fs::remove_file(&xmp);
        }
    }

    #[test]
    fn flag_mapping_matrix() {
        // Rating=-1 → reject（优先于 Label）
        assert_eq!(
            flag_from_xmp(&XmpMetadata {
                rating: 0,
                rejected: true,
                label: "Green".into(),
                ..Default::default()
            }),
            "reject"
        );
        // Label=Green → pick（宿主历史约定）
        assert_eq!(
            flag_from_xmp(&XmpMetadata {
                rating: 3,
                label: "Green".into(),
                ..Default::default()
            }),
            "pick"
        );
        // Label=Red → reject（旧文件兼容）
        assert_eq!(
            flag_from_xmp(&XmpMetadata {
                rating: 0,
                label: "Red".into(),
                ..Default::default()
            }),
            "reject"
        );
        // 其余（含 LUMEN RAW 的其它色标）→ none
        assert_eq!(
            flag_from_xmp(&XmpMetadata {
                rating: 2,
                label: "Blue".into(),
                ..Default::default()
            }),
            "none"
        );
        assert_eq!(
            flag_from_xmp(&XmpMetadata {
                rating: 4,
                ..Default::default()
            }),
            "none"
        );
    }

    #[test]
    fn roundtrip_rating_through_sidecar() {
        // 评级闭环：XMP 仍是星级的真值。
        //
        // 旗标的闭环**不在这里**：pick 自 2026-10 起由 cullstore 存
        // （`.gallerycull.json`），写 XMP 只剩淘汰（Rating=-1）。旗标闭环见
        // `cullstore::tests::upsert_then_load_roundtrip`。
        for rating in [0u8, 1, 3, 5] {
            let img = std::env::temp_dir().join(format!(
                "xmp_rt_{}_{}.jpg",
                std::process::id(),
                rating
            ));
            let xmp = get_xmp_path(&img);
            let _ = fs::remove_file(&xmp);
            write_xmp(&img, rating, "none", None).expect("写应成功");
            let back = read_xmp_full(&xmp).expect("读应成功");
            assert_eq!(back.rating, rating, "rating 闭环失败");
            assert_eq!(flag_from_xmp(&back), "none", "未淘汰不该读成旗标");
            let _ = fs::remove_file(&xmp);
        }
    }

    #[test]
    fn reject_roundtrips_as_reject() {
        let img = std::env::temp_dir().join(format!("xmp_rt_reject_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);
        write_xmp(&img, 0, "reject", None).expect("写应成功");
        let back = read_xmp_full(&xmp).expect("读应成功");
        assert_eq!(flag_from_xmp(&back), "reject", "淘汰必须读回 reject");
        assert!(back.rejected, "Rating=-1 必须置 rejected");
        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn pick_is_not_encoded_as_colour_label() {
        // 回归护栏：pick 一旦再被写成 Label=Green，Lightroom 的绿标就又变成"留用"，
        // 且按 U 清除时会把用户色标删掉。这条锁住"不写"。
        let img = std::env::temp_dir().join(format!("xmp_pick_nolabel_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);
        write_xmp(&img, 4, "pick", None).expect("写应成功");
        let content = fs::read_to_string(&xmp).unwrap();
        assert!(
            !content.contains("<xmp:Label>"),
            "pick 不得写色标: {}",
            content
        );
        assert!(content.contains("<xmp:Rating>4</xmp:Rating>"));
        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn lightroom_main_block_with_all_ns_is_not_replaced() {
        // 关键风险：Lightroom 的主块也可能同时声明 xmp/exif/crs/aux（但顺序不同）。
        // 认不出来时必须**追加**本方块，绝不能替换 —— 否则吞掉 LR 的调色数据。
        let doc = r#"<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmlns:exif="http://ns.adobe.com/exif/1.0/"
    xmlns:aux="http://ns.adobe.com/exif/1.0/aux/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/">
   <crs:Temperature>5500</crs:Temperature>
   <crs:Contrast2012>+25</crs:Contrast2012>
   <xmp:Label>Red</xmp:Label>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
"#;
        let img = std::env::temp_dir().join(format!("xmp_lrmain_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(&xmp, doc).unwrap();

        let meta = XmpMetadata {
            rating: 2,
            ..Default::default()
        };
        write_xmp_preserving(&img, &meta).unwrap();
        let after = fs::read_to_string(&xmp).unwrap();

        assert!(
            after.contains("<crs:Contrast2012>+25</crs:Contrast2012>"),
            "LR 调色数据必须存活"
        );
        assert!(
            after.contains("<crs:Temperature>5500</crs:Temperature>"),
            "LR 色温必须存活"
        );
        assert!(
            after.contains("<xmp:Label>Red</xmp:Label>"),
            "LR 色标必须存活"
        );
        assert!(
            after.contains("<xmp:Rating>2</xmp:Rating>"),
            "本方星级应被写入（追加块）"
        );
        assert_eq!(
            after.matches("<rdf:Description").count(),
            2,
            "应为两个块（LR 块 + 本方块）"
        );
        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn read_reject_as_minus_one_not_one_star() {
        // 回归：旧实现把 -1 裸扫成 1 星
        let img = std::env::temp_dir().join(format!("xmp_readneg_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(
            &xmp,
            r#"<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
   <xmp:Rating>-1</xmp:Rating>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
"#,
        )
        .unwrap();
        let rating = read_xmp_full(&xmp).expect("应可读").rating;
        assert_eq!(rating, 0, "-1 是 reject，不是 1 星");
        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn test_xmp_write_and_read() {
        let temp_dir = std::env::temp_dir();
        let test_img = temp_dir.join("test_photo_sample.jpg");
        let xmp_file = write_xmp(&test_img, 4, "pick", None).expect("Should write xmp");
        assert!(xmp_file.exists());

        let meta = read_xmp_full(&xmp_file).expect("Should read xmp");
        assert_eq!(meta.rating, 4);
        // pick 不再写色标（旗标已迁到 cullstore）
        assert_eq!(meta.label, "");

        // Clean up
        let _ = fs::remove_file(xmp_file);
    }

    #[test]
    fn test_xmp_metadata_update() {
        let temp_dir = std::env::temp_dir();
        let test_img = temp_dir.join("test_lens_sample.jpg");
        let _ = write_xmp(&test_img, 5, "pick", None);

        let xmp_file = update_xmp_metadata(
            &test_img,
            Some("Voigtlander 50mm F2 APO"),
            Some("50mm"),
            Some("f/2.0"),
        )
        .expect("Should update metadata");

        let full_meta = read_xmp_full(&xmp_file).expect("Should read full xmp");
        assert_eq!(full_meta.rating, 5);
        assert_eq!(full_meta.label, "");
        assert_eq!(
            full_meta.lens_model.as_deref(),
            Some("Voigtlander 50mm F2 APO")
        );
        assert_eq!(full_meta.focal_length.as_deref(), Some("50mm"));
        assert_eq!(full_meta.aperture.as_deref(), Some("f/2.0"));

        let _ = fs::remove_file(xmp_file);
    }

    #[test]
    fn test_xmp_tone_update() {
        let temp_dir = std::env::temp_dir();
        let test_img = temp_dir.join("test_tone_sample.jpg");
        let _ = write_xmp(&test_img, 3, "pick", None);

        // 契约修正：色温滑杆是 ±100 相对偏移，旧测试传 5350（绝对 Kelvin）并断言
        // 原样读回 —— 那正是把 30K 当 +30 写进 Lightroom 的历史 bug。现在写入夹紧
        // 到 +100 并落到 crs:Temperature2012。
        let xmp_file = update_xmp_tone(
            &test_img,
            Some(0.65),
            Some(-20.0),
            Some(45.0),
            Some(5350.0),
            Some(5.0),
            Some(10.0),
        )
        .expect("Should update tone");

        let written = fs::read_to_string(&xmp_file).unwrap();
        assert!(
            written.contains("<crs:Temperature2012>+100</crs:Temperature2012>"),
            "5350 应夹紧到 +100 并写 2012: {}",
            written
        );

        let full_meta = read_xmp_full(&xmp_file).expect("Should read full xmp");
        assert_eq!(full_meta.rating, 3);
        assert_eq!(full_meta.label, "");
        assert_eq!(full_meta.exposure, Some(0.65));
        assert_eq!(full_meta.highlights, Some(-20.0));
        assert_eq!(full_meta.shadows, Some(45.0));
        assert_eq!(full_meta.temperature, Some(100.0), "夹紧后读回 +100");
        assert_eq!(full_meta.tint, Some(5.0));
        assert_eq!(full_meta.contrast, Some(10.0));

        let _ = fs::remove_file(xmp_file);
    }

    #[test]
    fn concurrent_writes_never_produce_truncated_xmp() {
        // 回归：旧的 `fs::write(&xmp_path, merged)` 是截断后写，并发调用会交错
        // 产出半写/截断的侧边栏。原子写（tmp → rename）后必须始终是完整文件。
        let img = std::env::temp_dir().join(format!("xmp_concurrent_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);

        // 先写一份合法侧边栏，保证并发开始前文件存在
        write_xmp(&img, 1, "none", None).expect("初始写应成功");

        let mut handles = Vec::new();
        for i in 0..8u8 {
            let img = img.clone();
            handles.push(std::thread::spawn(move || {
                let _ = write_xmp(&img, (i % 5) + 1, "none", None);
            }));
        }
        for h in handles {
            h.join().expect("并发写线程不应 panic");
        }

        // 内容必须仍可解析，且以 xpacket 尾正常收尾 —— 不存在半写/截断。
        let meta = read_xmp_full(&xmp).expect("并发写后侧边栏必须仍可解析");
        assert!(meta.rating <= 5, "rating 应在 0..=5: {}", meta.rating);
        let content = fs::read_to_string(&xmp).unwrap();
        assert!(
            content.contains("<?xpacket end=\"w\"?>"),
            "侧边栏必须以 xpacket 尾正常收尾（不得半写）: {}",
            content
        );
        assert!(
            content.contains("<xmp:Rating>"),
            "侧边栏必须含本方块: {}",
            content
        );

        let _ = fs::remove_file(&xmp);
    }

    // ---------------------------------------------------------------------
    // FR-02 色标：`xmp:Label` 是**单值属性**，一个文件里只能有一份。
    //
    // Lightroom 会把色标写进它自己的 `rdf:Description`；本应用追加的方块也在
    // 同一个 `rdf:RDF` 里。两边各写一份 = 同一属性两个值，读取方取谁全靠实现
    // 细节。下列用例锁住三条：
    // 1. 本方块外已有色标时，本方块**不再**写色标（否则立刻造出两份）；
    // 2. 用户主动改色标时，就地改那唯一一份，不新增第二份；
    // 3. 清除色标时，两份都不能留（否则清了个寂寞）。
    // ---------------------------------------------------------------------

    /// 带色标的 Lightroom 侧边栏：色标在它自己的方块里，另有需要原样保留的标签。
    fn lightroom_sidecar_with_label(label: &str) -> String {
        format!(
            "<?xpacket begin=\"\u{feff}\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
             <x:xmpmeta xmlns:x=\"adobe:ns:meta/\" x:xmptk=\"Adobe XMP Core\">\n\
             \x20 <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
             \x20  <rdf:Description rdf:about=\"\"\n\
             \x20    xmlns:lr=\"http://ns.adobe.com/lightroom/1.0/\"\n\
             \x20    xmlns:dc=\"http://purl.org/dc/elements/1.1/\"\n\
             \x20    xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\">\n\
             \x20   <xmp:Label>{}</xmp:Label>\n\
             \x20   <lr:hierarchicalSubject>\n\
             \x20    <rdf:Bag><rdf:li>Trips|Alps</rdf:li></rdf:Bag>\n\
             \x20   </lr:hierarchicalSubject>\n\
             \x20   <dc:subject><rdf:Bag><rdf:li>landscape</rdf:li></rdf:Bag></dc:subject>\n\
             \x20  </rdf:Description>\n\
             \x20 </rdf:RDF>\n\
             </x:xmpmeta>\n\
             <?xpacket end=\"w\"?>\n",
            label
        )
    }

    #[test]
    fn setting_label_writes_exactly_one_label() {
        let img = std::env::temp_dir().join(format!("xmp_label_set_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);

        write_xmp(&img, 0, "none", Some("Red")).expect("设色标应成功");
        let content = fs::read_to_string(&xmp).unwrap();

        assert_eq!(
            content.matches("<xmp:Label>").count(),
            1,
            "一个文件只能有一份 xmp:Label: {}",
            content
        );
        assert!(content.contains("<xmp:Label>Red</xmp:Label>"), "{}", content);
        assert_eq!(read_xmp_full(&xmp).unwrap().label, "Red");

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn setting_label_replaces_foreign_label_in_place() {
        let img = std::env::temp_dir().join(format!("xmp_label_foreign_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(&xmp, lightroom_sidecar_with_label("Blue")).unwrap();

        write_xmp(&img, 0, "none", Some("Red")).expect("改色标应成功");
        let content = fs::read_to_string(&xmp).unwrap();

        assert_eq!(
            content.matches("<xmp:Label>").count(),
            1,
            "改色标不得造出第二份: {}",
            content
        );
        assert!(content.contains("<xmp:Label>Red</xmp:Label>"), "{}", content);
        assert!(!content.contains("Blue"), "旧色标必须被替换: {}", content);
        // 第三方数据必须逐字保留
        assert!(content.contains("Trips|Alps"), "关键词被摧毁: {}", content);
        assert!(content.contains("landscape"), "dc:subject 被摧毁: {}", content);
        assert_eq!(read_xmp_full(&xmp).unwrap().label, "Red");

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn clearing_label_removes_every_occurrence() {
        // 本方块里有一份，清除后必须彻底消失（否则 Lightroom 里还是红的）
        let img = std::env::temp_dir().join(format!("xmp_label_clear_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);

        write_xmp(&img, 0, "none", Some("Red")).expect("设色标应成功");
        write_xmp(&img, 0, "none", Some("")).expect("清色标应成功");
        let content = fs::read_to_string(&xmp).unwrap();

        assert!(
            !content.contains("<xmp:Label>"),
            "清除后不得残留色标: {}",
            content
        );
        assert_eq!(read_xmp_full(&xmp).unwrap().label, "");

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn clearing_foreign_label_keeps_third_party_data() {
        let img = std::env::temp_dir().join(format!("xmp_label_clear_lr_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(&xmp, lightroom_sidecar_with_label("Blue")).unwrap();

        write_xmp(&img, 0, "none", Some("")).expect("清色标应成功");
        let content = fs::read_to_string(&xmp).unwrap();

        assert!(!content.contains("<xmp:Label>"), "{}", content);
        assert!(content.contains("Trips|Alps"), "{}", content);
        assert!(content.contains("landscape"), "{}", content);

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn tone_update_does_not_duplicate_foreign_label() {
        // 改调色时 `read_sidecar` 会把整份文档的色标读进 meta；若原样写进本方块，
        // 就会在同一个文件里出现两个 xmp:Label。去重必须发生在写入层。
        let img = std::env::temp_dir().join(format!("xmp_label_tone_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        fs::write(&xmp, lightroom_sidecar_with_label("Blue")).unwrap();

        update_xmp_tone(&img, Some(0.5), Some(0.0), Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .expect("改调色应成功");
        let content = fs::read_to_string(&xmp).unwrap();

        assert_eq!(
            content.matches("<xmp:Label>").count(),
            1,
            "改调色不得复制色标: {}",
            content
        );
        assert!(content.contains("<xmp:Label>Blue</xmp:Label>"), "{}", content);
        assert!(content.contains("<crs:Exposure2012>+0.50</crs:Exposure2012>"));

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn rating_write_without_label_keeps_existing_label() {
        let img = std::env::temp_dir().join(format!("xmp_label_keep_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);

        write_xmp(&img, 0, "none", Some("Purple")).expect("设色标应成功");
        // label=None 表示"不动色标"
        write_xmp(&img, 5, "pick", None).expect("改评级应成功");

        let content = fs::read_to_string(&xmp).unwrap();
        assert!(content.contains("<xmp:Label>Purple</xmp:Label>"), "{}", content);
        assert!(content.contains("<xmp:Rating>5</xmp:Rating>"), "{}", content);
        assert_eq!(content.matches("<xmp:Label>").count(), 1);

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn invalid_label_is_rejected_and_writes_nothing() {
        let img = std::env::temp_dir().join(format!("xmp_label_bad_{}.jpg", std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);

        let err = write_xmp(&img, 0, "none", Some("Pink")).expect_err("非法色标必须拒写");
        assert!(err.contains("色标"), "错误信息应说明色标: {}", err);
        assert!(!xmp.exists(), "拒写时不该留下侧边栏");

        let _ = fs::remove_file(&xmp);
    }

    // ---------------------------------------------------------------------
    // issue #200：ACR / PS 精修痕迹的判据
    //
    // 判据必须**窄**：`crs:` 前缀在本应用自己写出的 sidecar 里也到处都是
    // （调色面板写 `<crs:Exposure2012>`），拿它当判据会把全部调过色的照片都标成
    // 「已修」。真正的信号是 Adobe 写 Camera Raw 设置时才附带的
    // `crs:HasSettings="True"` **属性**。
    // ---------------------------------------------------------------------
    fn temp_img(tag: &str) -> (PathBuf, PathBuf) {
        let img = std::env::temp_dir().join(format!("xmp_acr_{}_{}.jpg", tag, std::process::id()));
        let xmp = get_xmp_path(&img);
        let _ = fs::remove_file(&xmp);
        let _ = fs::remove_file(img.with_extension("acr"));
        (img, xmp)
    }

    /// Adobe 写下的 `crs:HasSettings="True"` 必须命中。
    #[test]
    fn adobe_has_settings_marks_retouched() {
        let (img, xmp) = temp_img("adobe");
        fs::write(
            &xmp,
            r#"<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 7.0-c000 1.000000, 0000/00/00-00:00:00        ">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
   crs:HasSettings="True"
   xmp:Rating="3">
   <crs:Exposure2012>+0.35</crs:Exposure2012>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>"#,
        )
        .unwrap();

        let meta = read_xmp_full(&xmp).expect("应可读");
        assert!(meta.acr_edited, "Adobe 写下的 HasSettings 必须命中");
        assert!(is_acr_edited_with_pair(&img, None));

        let _ = fs::remove_file(&xmp);
    }

    /// 小写 `true` 也要认（不同版本的 Adobe 写法不一致）。
    #[test]
    fn lowercase_has_settings_marks_retouched() {
        let (_, xmp) = temp_img("lower");
        fs::write(&xmp, r#"<rdf:Description crs:HasSettings="true"/>"#).unwrap();
        assert!(read_xmp_full(&xmp).expect("应可读").acr_edited);
        let _ = fs::remove_file(&xmp);
    }

    /// **本应用自己写出的调色 sidecar 不得被判成已修** —— 这是判据的墓碑。
    ///
    /// 退化成 `content.contains("crs:")` 或 `contains("Exposure2012")` 时，
    /// 只要在本应用里调过一次色就会被误标，用户再也分不清哪些真进过 PS。
    #[test]
    fn our_own_tone_edit_is_not_acr_edited() {
        let (img, xmp) = temp_img("own");
        let toned = XmpMetadata {
            acr_edited: false,
            rating: 4,
            label: String::new(),
            rejected: false,
            lens_model: Some("RF 24-70mm F2.8".into()),
            focal_length: Some("50mm".into()),
            aperture: Some("f/2.8".into()),
            exposure: Some(0.65),
            highlights: Some(-20.0),
            shadows: Some(15.0),
            temperature: Some(8.0),
            tint: Some(-3.0),
            contrast: Some(12.0),
            ..Default::default()
        };
        write_xmp_preserving(&img, &toned).expect("写入调色侧边栏应成功");

        let content = fs::read_to_string(&xmp).unwrap();
        assert!(
            content.contains("crs:Exposure2012"),
            "前提：确实写了 crs 元素"
        );
        assert!(
            !content.contains("HasSettings"),
            "前提：本应用不该写 HasSettings"
        );

        assert!(
            !read_xmp_full(&xmp).expect("应可读").acr_edited,
            "本应用自己的调色被判成了「已修」—— 判据太宽"
        );
        assert!(!is_acr_edited_with_pair(&img, None));
        let _ = fs::remove_file(&xmp);
    }

    /// 旁证：没有 sidecar，但照片旁出现同名 `.acr` 也算修过。
    #[test]
    fn acr_file_alone_marks_retouched() {
        let (img, xmp) = temp_img("acrfile");
        assert!(!is_acr_edited_with_pair(&img, None), "什么都没有时不该判成已修");
        fs::write(img.with_extension("acr"), b"ACR\0placeholder").unwrap();
        assert!(is_acr_edited_with_pair(&img, None), ".acr 旁证必须命中");
        let _ = fs::remove_file(img.with_extension("acr"));
        let _ = fs::remove_file(&xmp);
    }

    /// 同名 `.acr` 是**目录**时不算修过：`exists()` 会误判，`is_file()` 不会。
    #[test]
    fn acr_directory_is_not_retouched() {
        let (img, xmp) = temp_img("acrdir");
        fs::create_dir_all(img.with_extension("acr")).unwrap();
        assert!(!is_acr_edited_with_pair(&img, None), "同名目录不是 ACR 产物");
        let _ = fs::remove_dir_all(img.with_extension("acr"));
        let _ = fs::remove_file(&xmp);
    }

    /// 默认构造必须是「没修过」—— 误选 Default 会让全库都亮「已修」。
    #[test]
    fn default_metadata_is_not_retouched() {
        assert!(!XmpMetadata::default().acr_edited);
    }

    // ---------------------------------------------------------------------
    // issue #208：ACR 18.3.1 实机证明「第二个 rdf:Description 被忽略」。
    // 有 ACR settings 块时，4 个相对参数必须并进同一个块；色温/色调是 App
    // 私有的相对值，写 gc: 命名空间，避免和 ACR 的绝对 crs:Tint 抢语义。
    // ---------------------------------------------------------------------
    fn acr_settings_doc(extra_open_attrs: &str, body: &str) -> String {
        format!(
            r#"<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Adobe XMP Core 7.0-c000">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    crs:Version="18.3.1"
    crs:ProcessVersion="15.4"
    crs:WhiteBalance="As Shot"
    crs:Temperature="5500"
    crs:Tint="+16"
    crs:Exposure2012="+0.88"
    crs:Contrast2012="+7"
    crs:Highlights2012="-54"
    crs:Shadows2012="+44"
    crs:HasSettings="True"{extra_open_attrs}>
{body}
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
"#
        )
    }

    #[test]
    fn acr_tone_merges_into_existing_settings_block() {
        let (img, xmp) = temp_img("acrmerge");
        fs::write(&xmp, acr_settings_doc("", "")).unwrap();

        let meta = XmpMetadata {
            rating: 4,
            exposure: Some(2.5),
            highlights: Some(-100.0),
            shadows: Some(100.0),
            temperature: Some(-15.0),
            tint: Some(-30.0),
            contrast: Some(40.0),
            ..Default::default()
        };
        write_xmp_preserving(&img, &meta).expect("合并 ACR 块应成功");

        let after = fs::read_to_string(&xmp).unwrap();
        assert_eq!(
            after.matches("crs:Exposure2012=\"").count(),
            1,
            "ACR 块里只能有一份 Exposure2012 属性: {}",
            after
        );
        assert!(after.contains("crs:Exposure2012=\"+2.50\""));
        assert!(after.contains("crs:Contrast2012=\"+40\""));
        assert!(after.contains("crs:Highlights2012=\"-100\""));
        assert!(after.contains("crs:Shadows2012=\"+100\""));
        assert!(
            !after.contains("<crs:Exposure2012>"),
            "不能再追加元素形式的 Exposure2012: {}",
            after
        );
        assert!(
            after.contains("crs:Temperature=\"5500\""),
            "ACR 绝对色温必须保留"
        );
        assert!(after.contains("crs:Tint=\"+16\""), "ACR 绝对色调必须保留");
        assert_eq!(
            after.matches("crs:Version=\"").count(),
            1,
            "不得新增第二个 ACR settings 信封"
        );
        assert_eq!(
            after.matches("crs:HasSettings=\"").count(),
            1,
            "不得新增/删除 HasSettings"
        );
        assert!(after.contains("xmlns:gc=\"https://galleryculling.app/ns/1.0\""));
        assert!(after.contains("gc:Temperature2012=\"-15\""));
        assert!(after.contains("gc:Tint2012=\"-30\""));

        let back = read_xmp_full(&xmp).expect("应可读回");
        assert_eq!(back.exposure, Some(2.5));
        assert_eq!(back.contrast, Some(40.0));
        assert_eq!(back.highlights, Some(-100.0));
        assert_eq!(back.shadows, Some(100.0));
        assert_eq!(back.temperature, Some(-15.0));
        assert_eq!(back.tint, Some(-30.0));

        let _ = fs::remove_file(&xmp);
    }

    // ---------------------------------------------------------------------
    // issue #209 R1：ACR 点「完成」会删除独立的第二个 rdf:Description。
    // 评级/色标/镜头/焦距/光圈不能只写在 App 独立块里，必须并入 ACR 主块，
    // 否则 ACR 回写后整组字段丢失（#208 A1 实机证据：19,968 B、顶层只剩 1 块）。
    // ---------------------------------------------------------------------

    /// 合成混合 sidecar：ACR settings 主块 + 携带评级/色标/镜头的 App 独立块。
    ///
    /// 不引用 `work/acr-208/` 本地样本（gitignored、换机器不存在）；字段与
    /// 结构按 #208 可行性报告 R1 节描述构造。
    fn acr_settings_doc_with_our_meta() -> String {
        acr_settings_doc("", "").replace(
            " </rdf:RDF>",
            r#"     <rdf:Description rdf:about=""
        xmlns:xmp="http://ns.adobe.com/xap/1.0/"
        xmlns:aux="http://ns.adobe.com/exif/1.0/aux/"
        xmlns:exif="http://ns.adobe.com/exif/1.0/"
        xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">
      <xmp:Rating>4</xmp:Rating>
      <xmp:Label>Red</xmp:Label>
      <aux:Lens>RF 24-70mm F2.8</aux:Lens>
      <aux:LensModel>RF 24-70mm F2.8</aux:LensModel>
      <exif:FocalLength>50mm</exif:FocalLength>
      <exif:FNumber>f/2.8</exif:FNumber>
    </rdf:Description>
 </rdf:RDF>"#,
        )
    }

    #[test]
    fn acr_block_preserves_rating_label_lens_after_app_round_trip() {
        let (img, xmp) = temp_img("r1meta");
        fs::write(&xmp, acr_settings_doc_with_our_meta()).unwrap();

        let meta = read_xmp_full(&xmp).expect("预置侧边栏应可读");
        assert_eq!(meta.rating, 4);
        assert_eq!(meta.label, "Red");
        assert_eq!(meta.lens_model.as_deref(), Some("RF 24-70mm F2.8"));
        assert_eq!(meta.focal_length.as_deref(), Some("50mm"));
        assert_eq!(meta.aperture.as_deref(), Some("f/2.8"));

        write_xmp_preserving(&img, &meta).expect("写入应成功");
        let after = fs::read_to_string(&xmp).unwrap();

        // 字段必须落在 ACR settings 主块内，而不是只存在独立 App 块里。
        let (s, e) = find_acr_settings_block_range(&after).expect("应仍有 ACR 块");
        let acr_block = &after[s..e];
        assert!(
            acr_block.contains("<xmp:Rating>4</xmp:Rating>"),
            "评级未并入 ACR 块: {}",
            acr_block
        );
        assert!(
            acr_block.contains("<xmp:Label>Red</xmp:Label>"),
            "色标未并入 ACR 块: {}",
            acr_block
        );
        assert!(
            acr_block.contains("<aux:LensModel>RF 24-70mm F2.8</aux:LensModel>"),
            "镜头未并入 ACR 块: {}",
            acr_block
        );
        assert!(
            acr_block.contains("<exif:FocalLength>50mm</exif:FocalLength>"),
            "焦距未并入 ACR 块: {}",
            acr_block
        );
        assert!(
            acr_block.contains("<exif:FNumber>f/2.8</exif:FNumber>"),
            "光圈未并入 ACR 块: {}",
            acr_block
        );

        // 模拟 ACR 点「完成」：独立 App 块被删除（#208 A1 实机证据）。
        let stripped = match find_our_block_range(&after) {
            Some((os, oe)) => format!("{}{}", &after[..os], &after[oe..]),
            None => after.clone(),
        };
        fs::write(&xmp, &stripped).unwrap();
        let back = read_xmp_full(&xmp).expect("剥离独立块后仍应可读");
        assert_eq!(back.rating, 4, "ACR 往返后评级丢失");
        assert_eq!(back.label, "Red", "ACR 往返后色标丢失");
        assert_eq!(
            back.lens_model.as_deref(),
            Some("RF 24-70mm F2.8"),
            "ACR 往返后镜头丢失"
        );
        assert_eq!(
            back.focal_length.as_deref(),
            Some("50mm"),
            "ACR 往返后焦距丢失"
        );
        assert_eq!(
            back.aperture.as_deref(),
            Some("f/2.8"),
            "ACR 往返后光圈丢失"
        );

        // ACR 自己的绝对色温/色调不得被我方覆盖（#208 PA 口径不退化）。
        assert!(
            after.contains("crs:Temperature=\"5500\""),
            "ACR 绝对色温被改动"
        );
        assert!(after.contains("crs:Tint=\"+16\""), "ACR 绝对色调被改动");

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn no_acr_block_still_writes_our_own_description() {
        // 护栏：没有 ACR settings 块时，旧路径（写本方块）行为不得被本条改动带坏。
        let (img, xmp) = temp_img("r1noacr");
        let meta = XmpMetadata {
            rating: 4,
            label: "Red".into(),
            lens_model: Some("RF 24-70mm F2.8".into()),
            focal_length: Some("50mm".into()),
            aperture: Some("f/2.8".into()),
            ..Default::default()
        };
        write_xmp_preserving(&img, &meta).expect("写入应成功");
        let after = fs::read_to_string(&xmp).unwrap();

        assert_eq!(
            after.matches("<rdf:Description").count(),
            1,
            "无 ACR 块时仍只写本方块: {}",
            after
        );
        assert!(after.contains("<xmp:Rating>4</xmp:Rating>"));
        assert!(after.contains("<xmp:Label>Red</xmp:Label>"));
        assert!(after.contains("<aux:LensModel>RF 24-70mm F2.8</aux:LensModel>"));
        let back = read_xmp_full(&xmp).expect("应可读回");
        assert_eq!(back.rating, 4);
        assert_eq!(back.label, "Red");
        assert_eq!(back.lens_model.as_deref(), Some("RF 24-70mm F2.8"));

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn acr_merge_does_not_add_has_settings_or_process_version() {
        let (img, xmp) = temp_img("acrnoenv");
        let doc = acr_settings_doc("", "")
            .replace("    crs:ProcessVersion=\"15.4\"\n", "")
            .replace("\n    crs:HasSettings=\"True\"", "");
        fs::write(&xmp, doc).unwrap();

        let meta = XmpMetadata {
            exposure: Some(1.0),
            ..Default::default()
        };
        write_xmp_preserving(&img, &meta).expect("无信封的 ACR 块也应可合并");

        let after = fs::read_to_string(&xmp).unwrap();
        assert!(
            !after.contains("HasSettings"),
            "PB 取消：App 不该补 HasSettings: {}",
            after
        );
        assert!(
            !after.contains("ProcessVersion"),
            "App 不该补 ProcessVersion: {}",
            after
        );
        assert!(after.contains("crs:Exposure2012=\"+1.00\""));

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn acr_absolute_tint_is_not_read_as_relative_without_gc() {
        let (_, xmp) = temp_img("acrtint");
        fs::write(&xmp, acr_settings_doc("", "")).unwrap();

        let meta = read_xmp_full(&xmp).expect("应可读");
        assert_eq!(
            meta.tint, None,
            "ACR 的 crs:Tint 是绝对色调，不能灌进 App 的 ±100 相对滑杆"
        );
        assert_eq!(
            meta.temperature, None,
            "ACR 的绝对 Kelvin 不能灌进 App 的 ±100 色温滑杆"
        );

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn gc_tint_and_temperature_win_over_acr_absolute_values() {
        let (_, xmp) = temp_img("acrgc");
        let extra = "\n    xmlns:gc=\"https://galleryculling.app/ns/1.0\"\n    gc:Temperature2012=\"-15\"\n    gc:Tint2012=\"-30\"";
        fs::write(&xmp, acr_settings_doc(extra, "")).unwrap();

        let meta = read_xmp_full(&xmp).expect("应可读");
        assert_eq!(meta.tint, Some(-30.0));
        assert_eq!(meta.temperature, Some(-15.0));

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn acr_tone_merge_removes_changed_element_forms() {
        let (img, xmp) = temp_img("acrelements");
        let body = r#"   <crs:Exposure2012>+0.88</crs:Exposure2012>
   <crs:Contrast2012>+7</crs:Contrast2012>
   <crs:Highlights2012>-54</crs:Highlights2012>
   <crs:Shadows2012>+44</crs:Shadows2012>"#;
        fs::write(&xmp, acr_settings_doc("", body)).unwrap();

        let meta = XmpMetadata {
            exposure: Some(2.5),
            contrast: Some(40.0),
            highlights: Some(-100.0),
            shadows: Some(100.0),
            ..Default::default()
        };
        write_xmp_preserving(&img, &meta).expect("元素形式的 ACR 块也应可合并");

        let after = fs::read_to_string(&xmp).unwrap();
        assert!(
            !after.contains("<crs:Exposure2012>"),
            "合并后不能留下元素形式的旧值: {}",
            after
        );
        assert!(after.contains("crs:Exposure2012=\"+2.50\""));
        assert_eq!(
            read_xmp_full(&xmp).expect("应可读").exposure,
            Some(2.5),
            "读侧必须拿到新属性值，而不是旧元素值"
        );

        let _ = fs::remove_file(&xmp);
    }

    fn acr_settings_doc_with_legacy_app_tint(value: &str) -> String {
        acr_settings_doc("", "").replace(
            " </rdf:RDF>",
            &format!(
                r#"     <rdf:Description rdf:about=""
        xmlns:xmp="http://ns.adobe.com/xap/1.0/"
        xmlns:aux="http://ns.adobe.com/exif/1.0/aux/"
        xmlns:exif="http://ns.adobe.com/exif/1.0/"
        xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/">
      <crs:Tint>{}</crs:Tint>
    </rdf:Description>
 </rdf:RDF>"#,
                value
            ),
        )
    }

    #[test]
    fn legacy_tint_element_is_read_even_with_acr_block() {
        let (_, xmp) = temp_img("acrtintelement");
        fs::write(&xmp, acr_settings_doc_with_legacy_app_tint("-30")).unwrap();

        let meta = read_xmp_full(&xmp).expect("应可读");
        assert_eq!(
            meta.tint,
            Some(-30.0),
            "旧 App 块里的 <crs:Tint> 元素仍按相对值读，兼容历史文件"
        );

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn acr_block_range_spans_nested_descriptions() {
        let body = r#"   <crs:ToneCurvePV2012>
    <rdf:Seq><rdf:li>0</rdf:li></rdf:Seq>
   </crs:ToneCurvePV2012>
   <rdf:Description rdf:about="">
    <crs:Exposure2012>+0.88</crs:Exposure2012>
   </rdf:Description>
   <crs:Marker>still-inside</crs:Marker>"#;
        let doc = acr_settings_doc("", body);
        let (start, end) = find_acr_settings_block_range(&doc).expect("应能找到完整 ACR 块");
        let block = &doc[start..end];
        assert!(
            block.contains("still-inside"),
            "块尾不能停在第一个嵌套 </rdf:Description>"
        );
        assert!(block.contains("</rdf:Description>"));
    }

    #[test]
    fn acr_settings_detection_ignores_lightroom_main_block() {
        let lr_main = r#"<rdf:Description rdf:about=""
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/">
   <crs:Temperature>5500</crs:Temperature>
   <crs:Contrast2012>+25</crs:Contrast2012>
  </rdf:Description>"#;
        assert!(
            !has_acr_settings_block(lr_main),
            "没有 crs:Version / ProcessVersion 的 LR 主块不是 ACR settings 块"
        );
        assert_eq!(find_acr_settings_block_open(lr_main), None);

        let acr = acr_settings_doc("", "");
        assert!(has_acr_settings_block(&acr));
        assert!(find_acr_settings_block_open(&acr).is_some());
    }

    // ---------------------------------------------------------------------
    // XML 实体转义与反转义（防 XML 注入 / CWE-91）
    // ---------------------------------------------------------------------

    #[test]
    fn escape_and_unescape_xml_handles_entities_and_control_chars() {
        let raw = "A & B <tag> \"double\" 'single'";
        let escaped = escape_xml(raw);
        assert_eq!(
            escaped,
            "A &amp; B &lt;tag&gt; &quot;double&quot; &apos;single&apos;"
        );
        assert_eq!(unescape_xml(&escaped), raw);

        // 单遍反转义不得把 &amp;lt; 双重解码成 <
        let literal_entity = "&lt;kept&gt;";
        let once_escaped = escape_xml(literal_entity);
        assert_eq!(once_escaped, "&amp;lt;kept&amp;gt;");
        assert_eq!(unescape_xml(&once_escaped), literal_entity);

        // XML 1.0 非法 ASCII 控制字符应被剔除，保留 \t / \n / \r
        let with_ctrl = "ok\x00\x01\x08\x0B\x0C\x1F\x7F\t\n\r!";
        assert_eq!(escape_xml(with_ctrl), "ok\t\n\r!");
    }

    #[test]
    fn update_xmp_metadata_escapes_xml_injection_on_fresh_sidecar() {
        let (photo, xmp) = temp_img("xmli_fresh");
        let payload = "50mm</aux:Lens><xmp:Canary>INJECTED</xmp:Canary><aux:Lens>";
        let xmp_path = update_xmp_metadata(&photo, Some(payload), Some("50&mm"), Some("f/2<8>"))
            .expect("写入带特殊字符的元数据应成功");
        let content = fs::read_to_string(&xmp_path).unwrap();

        assert!(
            !content.contains("<aux:Lens>50mm</aux:Lens><xmp:Canary>INJECTED</xmp:Canary>"),
            "未转义 XML 注入: {}",
            content
        );
        assert!(
            !content.contains("<xmp:Canary>INJECTED</xmp:Canary>"),
            "不得注入兄弟 XML 元素: {}",
            content
        );
        assert!(
            content.contains(
                "<aux:Lens>50mm&lt;/aux:Lens&gt;&lt;xmp:Canary&gt;INJECTED&lt;/xmp:Canary&gt;&lt;aux:Lens&gt;</aux:Lens>"
            ),
            "应写出转义实体: {}",
            content
        );
        assert!(content.contains("<exif:FocalLength>50&amp;mm</exif:FocalLength>"));
        assert!(content.contains("<exif:FNumber>f/2&lt;8&gt;</exif:FNumber>"));

        let back = read_xmp_full(&xmp_path).expect("应可读回");
        assert_eq!(back.lens_model.as_deref(), Some(payload));
        assert_eq!(back.focal_length.as_deref(), Some("50&mm"));
        assert_eq!(back.aperture.as_deref(), Some("f/2<8>"));

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn update_xmp_metadata_escapes_xml_injection_on_acr_sidecar() {
        let (photo, xmp) = temp_img("xmli_acr");
        fs::write(&xmp, acr_settings_doc("", "")).unwrap();

        let payload = "50mm</aux:Lens><xmp:Canary>INJECTED</xmp:Canary><aux:Lens>";
        let xmp_path = update_xmp_metadata(&photo, Some(payload), Some("35&50mm"), Some("f/1.4\""))
            .expect("ACR 旁车写入带特殊字符的元数据应成功");
        let content = fs::read_to_string(&xmp_path).unwrap();

        assert!(
            !content.contains("<aux:Lens>50mm</aux:Lens><xmp:Canary>INJECTED</xmp:Canary>"),
            "ACR 块未转义 XML 注入: {}",
            content
        );
        assert!(
            !content.contains("<xmp:Canary>INJECTED</xmp:Canary>"),
            "ACR 块不得注入兄弟 XML 元素: {}",
            content
        );
        assert!(
            content.contains(
                "<aux:Lens>50mm&lt;/aux:Lens&gt;&lt;xmp:Canary&gt;INJECTED&lt;/xmp:Canary&gt;&lt;aux:Lens&gt;</aux:Lens>"
            ),
            "ACR 块应写出转义实体: {}",
            content
        );
        assert!(content.contains("<exif:FocalLength>35&amp;50mm</exif:FocalLength>"));
        assert!(content.contains("<exif:FNumber>f/1.4&quot;</exif:FNumber>"));

        let back = read_xmp_full(&xmp_path).expect("应可读回");
        assert_eq!(back.lens_model.as_deref(), Some(payload));
        assert_eq!(back.focal_length.as_deref(), Some("35&50mm"));
        assert_eq!(back.aperture.as_deref(), Some("f/1.4\""));

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn update_xmp_tone_escapes_untrusted_sidecar_lens_in_our_block() {
        let (photo, xmp) = temp_img("xmli_tone_untrusted");
        let untrusted = r#"<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:lr="http://ns.adobe.com/lightroom/1.0/"
    xmlns:aux="http://ns.adobe.com/exif/1.0/aux/">
   <aux:LensModel><xmp:Canary>INJECTED</xmp:Canary></aux:LensModel>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
"#;
        fs::write(&xmp, untrusted).unwrap();

        update_xmp_tone(&photo, Some(0.5), None, None, None, None, None).expect("更新调色应成功");
        let content = fs::read_to_string(&xmp).unwrap();
        let (start, end) = find_our_block_range(&content).expect("应追加本方 GalleryCulling 块");
        let our_block = &content[start..end];

        assert!(
            !our_block.contains("<xmp:Canary>INJECTED</xmp:Canary>"),
            "本方块不得出现未转义注入标签: {}",
            our_block
        );
        assert!(
            our_block.contains(
                "<aux:LensModel>&lt;xmp:Canary&gt;INJECTED&lt;/xmp:Canary&gt;</aux:LensModel>"
            ),
            "本方块应写出转义实体: {}",
            our_block
        );

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn roundtrip_special_chars_does_not_double_escape() {
        let (photo, xmp) = temp_img("xmli_roundtrip");
        let lens = "Voigtlander & Sohn <50mm> \"APO\" 'L'";

        update_xmp_metadata(&photo, Some(lens), None, None).expect("首次写入应成功");
        let first = fs::read_to_string(&xmp).unwrap();
        assert!(first.contains(
            "<aux:LensModel>Voigtlander &amp; Sohn &lt;50mm&gt; &quot;APO&quot; &apos;L&apos;</aux:LensModel>"
        ));
        assert_eq!(
            read_xmp_full(&xmp)
                .expect("首次读回应成功")
                .lens_model
                .as_deref(),
            Some(lens)
        );

        // 再次通过 update_xmp_tone 触发读回 + 重写，不得出现 &amp;amp; 等双重转义
        update_xmp_tone(&photo, Some(0.25), None, None, None, None, None).expect("二次写入应成功");
        let second = fs::read_to_string(&xmp).unwrap();
        assert!(
            !second.contains("&amp;amp;"),
            "二次写入发生了双重转义: {}",
            second
        );
        assert!(second.contains(
            "<aux:LensModel>Voigtlander &amp; Sohn &lt;50mm&gt; &quot;APO&quot; &apos;L&apos;</aux:LensModel>"
        ));
        assert_eq!(
            read_xmp_full(&xmp)
                .expect("二次读回应成功")
                .lens_model
                .as_deref(),
            Some(lens)
        );

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn patch_label_and_set_attribute_escape_values() {
        let doc =
            r#"<rdf:Description xmp:Label="Blue"><xmp:Label>Blue</xmp:Label></rdf:Description>"#;
        let occs = find_label_occurrences(doc);
        assert_eq!(occs.len(), 2);

        let patched_attr = patch_label(doc, &occs[0], "A\"&<B>");
        assert!(patched_attr.contains("xmp:Label=\"A&quot;&amp;&lt;B&gt;\""));

        let patched_elem = patch_label(doc, &occs[1], "A&<B>");
        assert!(patched_elem.contains("<xmp:Label>A&amp;&lt;B&gt;</xmp:Label>"));

        let open = r#"<rdf:Description crs:Exposure2012="+0.50">"#;
        let updated = set_attribute(open, "crs:Exposure2012", "1\"<>&'");
        assert!(updated.contains("crs:Exposure2012=\"1&quot;&lt;&gt;&amp;&apos;\""));

        let inserted = set_attribute(open, "gc:Custom", "x\"&<y>\x00");
        assert!(inserted.contains("gc:Custom=\"x&quot;&amp;&lt;y&gt;\""));
    }

    #[test]
    fn chinese_color_label_set_roundtrip() {
        let (img, xmp) = temp_img("zh_cn_labels");
        let cfg = crate::models::XmpInteropConfig {
            color_labels: crate::models::XmpColorLabelSet::lightroom_zh_cn(),
            ..Default::default()
        };
        write_xmp_with_config(&img, 4, "none", Some("Red"), &cfg).expect("写中文红色标");
        let raw_xml = fs::read_to_string(&xmp).expect("读 XMP");
        assert!(
            raw_xml.contains("<xmp:Label>红色</xmp:Label>"),
            "应写出中文色标: {}",
            raw_xml
        );

        let meta = read_xmp_full_with_config(&xmp, &cfg).expect("读回中文色标");
        assert_eq!(meta.label, "Red");
        assert_eq!(meta.rating, 4);

        write_xmp_with_config(&img, 4, "none", Some("紫色"), &cfg).expect("按中文输入写紫色");
        let raw_xml2 = fs::read_to_string(&xmp).expect("读 XMP");
        assert!(raw_xml2.contains("<xmp:Label>紫色</xmp:Label>"));
        assert_eq!(
            read_xmp_full_with_config(&xmp, &cfg).unwrap().label,
            "Purple"
        );
        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn photoshop_urgency_dual_sync_and_read_precedence() {
        let (img, xmp) = temp_img("urgency_sync");
        let cfg_sync = crate::models::XmpInteropConfig {
            color_labels: crate::models::XmpColorLabelSet::lightroom_english(),
            urgency_dual_sync: true,
            urgency_read_precedence: "xmp_label".to_string(),
            ..Default::default()
        };
        write_xmp_with_config(&img, 3, "none", Some("Green"), &cfg_sync).expect("双写色标");
        let raw_xml = fs::read_to_string(&xmp).expect("读 XMP");
        assert!(raw_xml.contains("<xmp:Label>Green</xmp:Label>"));
        assert!(raw_xml.contains("<photoshop:Urgency>3</photoshop:Urgency>"));

        // 构造冲突：xmp:Label=Red, photoshop:Urgency=4 (Blue)
        let conflict_xml = raw_xml
            .replace("<xmp:Label>Green</xmp:Label>", "<xmp:Label>Red</xmp:Label>")
            .replace(
                "<photoshop:Urgency>3</photoshop:Urgency>",
                "<photoshop:Urgency>4</photoshop:Urgency>",
            );
        fs::write(&xmp, conflict_xml).unwrap();

        assert_eq!(
            read_xmp_full_with_config(&xmp, &cfg_sync).unwrap().label,
            "Red",
            "xmp_label 优先时应读到 Red"
        );
        let cfg_urgency_first = crate::models::XmpInteropConfig {
            urgency_read_precedence: "photoshop_urgency".to_string(),
            ..cfg_sync.clone()
        };
        assert_eq!(
            read_xmp_full_with_config(&xmp, &cfg_urgency_first)
                .unwrap()
                .label,
            "Blue",
            "urgency 优先时应读到 Blue"
        );

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn pick_handoff_xmp_keyword_and_fallback_rating_preserve_user_data() {
        let (img, xmp) = temp_img("pick_handoff");
        let cfg_kw = crate::models::XmpInteropConfig {
            pick_handoff_mode: "xmp_keyword".to_string(),
            pick_handoff_keyword: "GC_Picked".to_string(),
            ..Default::default()
        };

        // 先写入用户自定义关键词和色标
        let patch = IptcPatch {
            keywords: Some(vec!["Portrait".to_string(), "Studio".to_string()]),
            keyword_merge_mode: KeywordMergeMode::Replace,
            ..Default::default()
        };
        update_xmp_metadata_with_iptc_returning(&img, None, None, None, Some(&patch), &cfg_kw)
            .expect("预置关键词");
        write_xmp_with_config(&img, 0, "pick", Some("Yellow"), &cfg_kw).expect("写 pick");
        let m1 = read_xmp_full_with_config(&xmp, &cfg_kw).expect("读回");
        assert!(m1.keywords.contains(&"GC_Picked".to_string()));
        assert!(m1.keywords.contains(&"Portrait".to_string()));
        assert_eq!(m1.label, "Yellow");

        // 取消 pick：只移走受管关键词，保留用户关键词与色标
        write_xmp_with_config(&img, 0, "none", Some("Yellow"), &cfg_kw).expect("取消 pick");
        let m2 = read_xmp_full_with_config(&xmp, &cfg_kw).expect("读回");
        assert!(!m2.keywords.contains(&"GC_Picked".to_string()));
        assert!(m2.keywords.contains(&"Portrait".to_string()));
        assert!(m2.keywords.contains(&"Studio".to_string()));
        assert_eq!(m2.label, "Yellow");

        // fallback_rating 模式：0 星 + pick 写入 1 星；取消 pick 恢复 0 星
        let cfg_fb = crate::models::XmpInteropConfig {
            pick_handoff_mode: "fallback_rating".to_string(),
            pick_handoff_rating: 1,
            ..Default::default()
        };
        write_xmp_with_config(&img, 0, "pick", Some("Yellow"), &cfg_fb).expect("写 fallback");
        assert_eq!(read_xmp_full_with_config(&xmp, &cfg_fb).unwrap().rating, 1);
        write_xmp_with_config(&img, 0, "none", Some("Yellow"), &cfg_fb).expect("清 fallback");
        assert_eq!(read_xmp_full_with_config(&xmp, &cfg_fb).unwrap().rating, 0);

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn iptc_patch_append_replace_and_preserves_third_party_namespaces() {
        let (img, xmp) = temp_img("iptc_preserve");
        let acr_xmp = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmlns:lr="http://ns.adobe.com/lightroom/1.0/"
    crs:HasSettings="True"
    crs:Exposure2012="+1.25">
   <lr:hierarchicalSubject>
    <rdf:Bag>
     <rdf:li>Places|Tokyo</rdf:li>
    </rdf:Bag>
   </lr:hierarchicalSubject>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>"#;
        fs::write(&xmp, acr_xmp).unwrap();

        let cfg = crate::models::XmpInteropConfig::default();
        let patch1 = IptcPatch {
            keywords: Some(vec!["Night".to_string(), "Street".to_string()]),
            keyword_merge_mode: KeywordMergeMode::Append,
            caption: Some("Shibuya crossing at night".to_string()),
            headline: Some("Tokyo Night".to_string()),
            creator: Some("Alice".to_string()),
            copyright: Some("© 2026 Alice".to_string()),
        };
        let (_, m1) =
            update_xmp_metadata_with_iptc_returning(&img, None, None, None, Some(&patch1), &cfg)
                .expect("第一次 IPTC 写入");
        assert_eq!(m1.keywords, vec!["Night", "Street"]);
        assert_eq!(m1.caption.as_deref(), Some("Shibuya crossing at night"));
        assert_eq!(m1.headline.as_deref(), Some("Tokyo Night"));
        assert_eq!(m1.creator.as_deref(), Some("Alice"));
        assert_eq!(m1.copyright.as_deref(), Some("© 2026 Alice"));

        // Append 合并去重
        let patch2 = IptcPatch {
            keywords: Some(vec!["street".to_string(), "Neon".to_string()]),
            keyword_merge_mode: KeywordMergeMode::Append,
            ..Default::default()
        };
        let (_, m2) =
            update_xmp_metadata_with_iptc_returning(&img, None, None, None, Some(&patch2), &cfg)
                .expect("追加关键词");
        assert_eq!(m2.keywords, vec!["Night", "Street", "Neon"]);
        assert_eq!(m2.caption.as_deref(), Some("Shibuya crossing at night"));

        // Replace 覆盖
        let patch3 = IptcPatch {
            keywords: Some(vec!["Final".to_string()]),
            keyword_merge_mode: KeywordMergeMode::Replace,
            ..Default::default()
        };
        let (_, m3) =
            update_xmp_metadata_with_iptc_returning(&img, None, None, None, Some(&patch3), &cfg)
                .expect("替换关键词");
        assert_eq!(m3.keywords, vec!["Final"]);

        // 第三方命名空间和 ACR 块完整保留
        let final_xml = fs::read_to_string(&xmp).unwrap();
        assert!(final_xml.contains("crs:HasSettings=\"True\""));
        assert!(final_xml.contains("crs:Exposure2012=\"+1.25\""));
        assert!(final_xml.contains("Places|Tokyo"));

        let _ = fs::remove_file(&xmp);
    }

    #[test]
    fn tiff_orientation_round_trip_and_preserves_acr_settings() {
        let (img, xmp) = temp_img("orient_acr");
        // Seed an ACR-edited XMP file with crs:ProcessVersion & custom edits
        let acr_xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:tiff="http://ns.adobe.com/tiff/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    tiff:Orientation="1"
    crs:Version="15.0"
    crs:ProcessVersion="11.0"
    crs:Exposure2012="+0.75"
    crs:HasSettings="True"
    crs:CustomKeep="PreserveMe">
    <xmp:Rating>4</xmp:Rating>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>"#;
        fs::write(&xmp, acr_xml).unwrap();

        write_orientation(&img, 6).expect("write_orientation(6) should succeed");
        let after6 = read_xmp_full(&xmp).expect("XMP should remain readable");
        assert_eq!(after6.orientation, Some(6));
        assert_eq!(after6.rating, 4);
        assert!(after6.acr_edited);
        assert_eq!(after6.exposure, Some(0.75));
        let raw6 = fs::read_to_string(&xmp).unwrap();
        assert!(raw6.contains("<tiff:Orientation>6</tiff:Orientation>"));
        assert!(!raw6.contains("tiff:Orientation=\"1\""));
        assert!(raw6.contains("crs:CustomKeep=\"PreserveMe\""));
        assert!(raw6.contains("crs:ProcessVersion=\"11.0\""));

        // Rotate again to 3 and verify it updates cleanly without duplicating
        write_orientation(&img, 3).expect("write_orientation(3) should succeed");
        let after3 = read_xmp_full(&xmp).expect("XMP should remain readable after second write");
        assert_eq!(after3.orientation, Some(3));
        assert_eq!(after3.rating, 4);
        assert!(after3.acr_edited);
        let raw3 = fs::read_to_string(&xmp).unwrap();
        assert!(raw3.contains("<tiff:Orientation>3</tiff:Orientation>"));
        assert!(!raw3.contains("<tiff:Orientation>6</tiff:Orientation>"));
        assert!(raw3.contains("crs:CustomKeep=\"PreserveMe\""));

        // Invalid orientations must be rejected
        assert!(write_orientation(&img, 0).is_err());
        assert!(write_orientation(&img, 9).is_err());

        let _ = fs::remove_file(&xmp);
    }
}
