//! photo/scan 域 DTO（issue #145 自 models.rs 拆出，纯导航搬移，语义零变化）。
//!
//! 包含：照片文件信息 / EXIF / 分组状态 / 扫描结果 / 目录模式 / 目录探测 / 导出项，
//! 以及 scan/export 取消哨兵 TASK_CANCELLED（scanner.rs 消费）。

use serde::{Deserialize, Serialize};

/// 跨域边：`PhotoGroupInfo.tone` 引用 lumen/tone 域的调色（façade 公开路径不变）。
use crate::models::ToneAdjustments;

/// 任务被用户取消时的哨兵错误文案。
///
/// `scan_folders_cmd` / `batch_export_cmd` 被取消时返回的 `Err` 字符串**精确等于**
/// 此常量（前端据此把「取消」与真实失败区分开，而不是显示一条错误 toast）。
pub const TASK_CANCELLED: &str = "任务已取消";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoFileInfo {
    pub name: String,
    pub extension: String,
    pub path: String,
    pub size: u64,
    pub mtime: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExifData {
    pub shutter_speed: Option<String>,
    pub aperture: Option<String>,
    pub iso: Option<String>,
    pub focal_length: Option<String>,
    pub date_time: Option<String>,
    pub camera_make: Option<String>,
    pub camera_model: Option<String>,
    pub lens_model: Option<String>,
    pub orientation: Option<u32>,
    #[serde(default)]
    pub exposure_bias: Option<String>,
    #[serde(default)]
    pub metering_mode: Option<String>,
    #[serde(default)]
    pub white_balance: Option<String>,
    #[serde(default)]
    pub flash: Option<String>,
    #[serde(default)]
    pub exposure_program: Option<String>,
    #[serde(default)]
    pub focal_length_35mm: Option<String>,
    #[serde(default)]
    pub color_space: Option<String>,
    #[serde(default)]
    pub pixel_width: Option<u32>,
    #[serde(default)]
    pub pixel_height: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PhotoGroupStatus {
    Complete,
    JpgOnly,
    RawOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoGroupInfo {
    pub id: String,
    pub base_name: String,
    pub jpg: Option<PhotoFileInfo>,
    pub raw: Option<PhotoFileInfo>,
    pub edited: Option<PhotoFileInfo>,
    pub tone: Option<ToneAdjustments>,
    pub status: PhotoGroupStatus,
    pub rating: u8,   // 0..5 stars
    pub flag: String, // "none", "pick", "reject"
    /// 色标：`""` 表示无色标，其余为 Red / Yellow / Green / Blue / Purple。
    /// 唯一真值是 XMP 的 `xmp:Label`（Lightroom 同一字段，双向可见）。
    pub label: String,
    pub has_xmp: bool,
    /// 配对 JPG（或 JPG-only 宿主）旁有没有同名 `.acr` 编辑旁车（issue #206）。
    ///
    /// 与 `has_xmp` 独立：`.acr` 只跟非 RAW 宿主复制；RAW 旁误放的 `.acr` 不计入。
    #[serde(default)]
    pub has_acr: bool,
    /// 是否经 ACR / Photoshop 精修过（issue #200）：sidecar 带 `crs:HasSettings="True"`，
    /// 或照片旁存在同名 `.acr`。与 `edited`（Luminar 往返产物）是两件事。
    #[serde(default)]
    pub retouched: bool,
    pub exif: Option<ExifData>,
    /// IPTC 关键词（来自 XMP `dc:subject`）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keywords: Vec<String>,
    /// IPTC 说明/描述（来自 XMP `dc:description`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caption: Option<String>,
    /// IPTC 标题（来自 XMP `photoshop:Headline`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headline: Option<String>,
    /// IPTC 作者（来自 XMP `dc:creator`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub creator: Option<String>,
    /// IPTC 版权（来自 XMP `dc:rights`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copyright: Option<String>,
    /// 生效方向（1..=8）：优先取 XMP `tiff:Orientation`，缺省回落内嵌 EXIF `Orientation`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orientation: Option<u32>,
    /// 递归扫描时照片所在的相对子目录路径（如 `"Day1/CardA"`）；根目录平铺扫描时为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderScanResult {
    pub groups: Vec<PhotoGroupInfo>,
    pub total_count: usize,
    pub jpg_folder: String,
    pub raw_folder: String,
}

/// 单目录内容识别结果（#66）：只决定「这一目录当什么源用」，不参与配对口径。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderMode {
    /// 只有 JPG（含 png/webp）
    JpgOnly,
    /// 只有 RAW
    RawOnly,
    /// JPG 与 RAW 同时存在
    Mixed,
    /// 根层一张可识别的照片都没有
    Empty,
}

/// `probe_folder_cmd` 的返回：一次 `read_dir` 的扩展名计数。
///
/// 刻意**不读 EXIF/XMP、不递归**：只回答「选一个目录时两个源该怎么填」。
/// `subdir_count` 只用于「根层为空但有子目录」的可操作提示。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderProbe {
    pub mode: FolderMode,
    pub jpg_count: usize,
    pub raw_count: usize,
    pub subdir_count: usize,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportItem {
    pub base_name: String,
    pub jpg_path: Option<String>,
    pub raw_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub camera_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rating: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exif: Option<ExifData>,
}
