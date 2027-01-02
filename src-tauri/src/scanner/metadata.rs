//! EXIF / XMP 元数据读取。
//!
//! 与目录遍历分开：本模块只回答「一张照片有什么元数据」，
//! 不关心它从哪个目录来。

use std::fs::File;
use std::io::BufReader;
use std::path::Path;

use crate::models::ExifData;

/// 按「**配对 JPG 优先、主路径兜底**」读一组照片的 EXIF。
///
/// 这个顺序是 ADR-010 修订后全项目唯一的读法：JPG 是 1.5MB 而 RAW 是 25MB，
/// 实测读 EXIF 差 80 倍（0.14 ms/张 vs 11.1 ms/张）。扫描路径（`scanner.rs`）
/// 与选片集（`album::resolve_documents`）早就统一到这一顺序，水印没有理由
/// 另立一套。
///
/// 两条路径都读不出来才返回 `None` —— **不编空壳**。调用方要能区分
/// 「没参数」与「文件读不出」。
pub fn read_exif_preferring_jpg(jpg: Option<&Path>, raw: Option<&Path>) -> Option<ExifData> {
    if let Some(j) = jpg {
        if let Some(data) = read_exif_metadata(j) {
            return Some(data);
        }
    }
    raw.and_then(read_exif_metadata)
}

/// 底层入口：打开照片并解析 EXIF 容器（issue #144 所称 open_reader）。
///
/// 三处读法共享这一步：EXIF 字段（`read_exif_metadata`）、水印顺序
/// （`read_exif_preferring_jpg`）、缩略图（`thumbnail.rs` 的方向角与内嵌
/// 缩略图）。只负责「打开 + 解析」，不关心字段语义 —— 缩略图要 IFD1 偏移、
/// 方向角要单个 tag，语义不同，不得并主函数。
pub fn open_exif_reader(file_path: &Path) -> Option<exif::Exif> {
    let file = File::open(file_path).ok()?;
    let mut bufreader = BufReader::new(file);
    exif::Reader::new().read_from_container(&mut bufreader).ok()
}

/// Read EXIF metadata from an image file
pub fn read_exif_metadata(file_path: &Path) -> Option<ExifData> {
    let exif = open_exif_reader(file_path)?;

    let mut data = ExifData::default();

    // Shutter speed
    if let Some(field) = exif.get_field(exif::Tag::ExposureTime, exif::In::PRIMARY) {
        if let exif::Value::Rational(ref vals) = field.value {
            if let Some(val) = vals.first() {
                if val.denom != 0 {
                    let sec = val.num as f64 / val.denom as f64;
                    if sec >= 1.0 {
                        data.shutter_speed = Some(format!("{:.1}s", sec));
                    } else {
                        let denom = (val.denom as f64 / val.num as f64).round() as u32;
                        data.shutter_speed = Some(format!("1/{}", denom));
                    }
                }
            }
        }
    }

    // Aperture
    if let Some(field) = exif.get_field(exif::Tag::FNumber, exif::In::PRIMARY) {
        if let exif::Value::Rational(ref vals) = field.value {
            if let Some(val) = vals.first() {
                if val.denom != 0 {
                    let f = val.num as f64 / val.denom as f64;
                    data.aperture = Some(format!("f/{:.1}", f));
                }
            }
        }
    }

    // ISO
    if let Some(field) = exif.get_field(exif::Tag::PhotographicSensitivity, exif::In::PRIMARY) {
        data.iso = Some(field.display_value().to_string());
    }

    // Focal length
    if let Some(field) = exif.get_field(exif::Tag::FocalLength, exif::In::PRIMARY) {
        if let exif::Value::Rational(ref vals) = field.value {
            if let Some(val) = vals.first() {
                if val.denom != 0 {
                    let fl = val.num as f64 / val.denom as f64;
                    data.focal_length = Some(format!("{:.0}mm", fl));
                }
            }
        }
    }

    // Capture Date / Time
    if let Some(field) = exif.get_field(exif::Tag::DateTimeOriginal, exif::In::PRIMARY) {
        data.date_time = Some(exif_clean(field));
    } else if let Some(field) = exif.get_field(exif::Tag::DateTime, exif::In::PRIMARY) {
        data.date_time = Some(exif_clean(field));
    }

    // Camera Make & Model
    if let Some(field) = exif.get_field(exif::Tag::Make, exif::In::PRIMARY) {
        data.camera_make = Some(exif_clean(field));
    }
    if let Some(field) = exif.get_field(exif::Tag::Model, exif::In::PRIMARY) {
        data.camera_model = Some(exif_clean(field));
    }

    // Lens Model
    if let Some(field) = exif.get_field(exif::Tag::LensModel, exif::In::PRIMARY) {
        data.lens_model = Some(exif_clean(field));
    }

    // Orientation (1..=8)
    if let Some(field) = exif.get_field(exif::Tag::Orientation, exif::In::PRIMARY) {
        if let Some(val) = field.value.get_uint(0) {
            data.orientation = Some(val);
        }
    }

    // Exposure Bias (EV)
    if let Some(field) = exif.get_field(exif::Tag::ExposureBiasValue, exif::In::PRIMARY) {
        if let exif::Value::SRational(ref vals) = field.value {
            if let Some(val) = vals.first() {
                if val.denom != 0 {
                    let ev = val.num as f64 / val.denom as f64;
                    if ev.abs() < 0.05 {
                        data.exposure_bias = Some("0 EV".to_string());
                    } else {
                        data.exposure_bias = Some(format!("{:+.1} EV", ev));
                    }
                }
            }
        }
    }

    // Metering Mode
    if let Some(field) = exif.get_field(exif::Tag::MeteringMode, exif::In::PRIMARY) {
        let cleaned = exif_clean(field);
        if !cleaned.is_empty() {
            data.metering_mode = Some(cleaned);
        }
    }

    // White Balance
    if let Some(field) = exif.get_field(exif::Tag::WhiteBalance, exif::In::PRIMARY) {
        let cleaned = exif_clean(field);
        if !cleaned.is_empty() {
            data.white_balance = Some(cleaned);
        }
    }

    // Flash
    if let Some(field) = exif.get_field(exif::Tag::Flash, exif::In::PRIMARY) {
        let cleaned = exif_clean(field);
        if !cleaned.is_empty() {
            data.flash = Some(cleaned);
        }
    }

    // Exposure Program
    if let Some(field) = exif.get_field(exif::Tag::ExposureProgram, exif::In::PRIMARY) {
        let cleaned = exif_clean(field);
        if !cleaned.is_empty() {
            data.exposure_program = Some(cleaned);
        }
    }

    // 35mm Equivalent Focal Length
    if let Some(field) = exif.get_field(exif::Tag::FocalLengthIn35mmFilm, exif::In::PRIMARY) {
        if let Some(val) = field.value.get_uint(0) {
            if val > 0 {
                data.focal_length_35mm = Some(format!("{}mm", val));
            }
        }
    }

    // Color Space
    if let Some(field) = exif.get_field(exif::Tag::ColorSpace, exif::In::PRIMARY) {
        let cleaned = exif_clean(field);
        if !cleaned.is_empty() {
            data.color_space = Some(cleaned);
        }
    }

    // Pixel Dimensions (ExifIFD PixelXDimension/PixelYDimension, falling back to ImageWidth/ImageLength)
    if let Some(val) = exif
        .get_field(exif::Tag::PixelXDimension, exif::In::PRIMARY)
        .or_else(|| exif.get_field(exif::Tag::ImageWidth, exif::In::PRIMARY))
        .and_then(|f| f.value.get_uint(0))
    {
        if val > 0 {
            data.pixel_width = Some(val);
        }
    }
    if let Some(val) = exif
        .get_field(exif::Tag::PixelYDimension, exif::In::PRIMARY)
        .or_else(|| exif.get_field(exif::Tag::ImageLength, exif::In::PRIMARY))
        .and_then(|f| f.value.get_uint(0))
    {
        if val > 0 {
            data.pixel_height = Some(val);
        }
    }

    Some(data)
}

/// EXIF 字段取文本值：剥掉 kam 引号再 trim 空白。
///
/// `exif` crate 的 `display_value()` 对字符串字段会返回带引号的形式
/// (`"Canon"`，而 Make/Model/LensModel 常常还在引号前后留空格)。这五处
/// 清洗逻辑逐字重复，抽出来只为让「什么样的值算干净」有一处定义。
fn exif_clean(field: &exif::Field) -> String {
    field
        .display_value()
        .to_string()
        .trim_matches('"')
        .trim()
        .to_string()
}

/// 测试夹具：带单个 `Make` 条目的最小 TIFF/EXIF 容器（little-endian）。
///
/// 只服务 issue #144 的回落/优先用例 —— 断言「读没读到、从哪条路径读到」，
/// 不关心字段值本身，故一个 ASCII tag 足够。`Make` ≤3 字符可内联（≤4 字节），
/// 免掉偏移计算。
#[cfg(test)]
pub(crate) fn exif_test_blob(make: &str) -> Vec<u8> {
    assert!(make.len() <= 3, "Make 须 ≤3 字符才能内联");
    let mut v = Vec::new();
    v.extend_from_slice(b"II"); // little-endian
    v.extend_from_slice(&42u16.to_le_bytes()); // TIFF magic
    v.extend_from_slice(&8u32.to_le_bytes()); // IFD0 紧跟 8 字节头
    v.extend_from_slice(&1u16.to_le_bytes()); // 1 条目
    v.extend_from_slice(&0x010Fu16.to_le_bytes()); // Make
    v.extend_from_slice(&2u16.to_le_bytes()); // ASCII
    v.extend_from_slice(&(make.len() as u32 + 1).to_le_bytes()); // 含 NUL
    let mut val = [0u8; 4];
    val[..make.len()].copy_from_slice(make.as_bytes());
    v.extend_from_slice(&val); // 内联值（补 0 即 NUL 结尾）
    v.extend_from_slice(&0u32.to_le_bytes()); // 下一 IFD = 0
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn scratch(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "gallery_exif_{}_{}_{}",
            tag,
            std::process::id(),
            nanos
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 裁决的契约：坏 JPG + 好 RAW → 回落 RAW（issue #144）。
    #[test]
    fn helper_falls_back_to_raw_when_jpg_corrupt() {
        let dir = scratch("fb");
        let jpg = dir.join("p.jpg");
        let raw = dir.join("p.ARW");
        std::fs::write(&jpg, b"this is not an image").unwrap();
        std::fs::write(&raw, exif_test_blob("RAW")).unwrap();

        let got = read_exif_preferring_jpg(Some(&jpg), Some(&raw))
            .expect("坏 JPG 必须回落 RAW，不该拿到 None");
        assert_eq!(got.camera_make.as_deref(), Some("RAW"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 好 JPG 在场时不读 RAW —— 0.14ms vs 11ms 的顺序契约。
    #[test]
    fn helper_prefers_jpg_when_both_readable() {
        let dir = scratch("pref");
        let jpg = dir.join("p.jpg");
        let raw = dir.join("p.ARW");
        std::fs::write(&jpg, exif_test_blob("JPG")).unwrap();
        std::fs::write(&raw, exif_test_blob("RAW")).unwrap();

        let got = read_exif_preferring_jpg(Some(&jpg), Some(&raw)).unwrap();
        assert_eq!(got.camera_make.as_deref(), Some("JPG"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 两路都读不出才 None —— 不编空壳。
    #[test]
    fn helper_returns_none_when_nothing_readable() {
        let dir = scratch("none");
        let jpg = dir.join("p.jpg"); // 不存在
        let raw = dir.join("p.ARW"); // 不存在
        assert!(
            read_exif_preferring_jpg(Some(&jpg), Some(&raw)).is_none(),
            "两路都在盘上缺失时必须 None"
        );
        assert!(read_exif_preferring_jpg(None, None).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 构造带 IFD0 + ExifIFD 的最小 TIFF/EXIF 容器，覆盖全部 9 个新增字段。
    fn full_exif_test_blob() -> Vec<u8> {
        let mut v = Vec::new();
        // TIFF header (little-endian): "II", magic 42, IFD0 offset = 8
        v.extend_from_slice(b"II");
        v.extend_from_slice(&42u16.to_le_bytes());
        v.extend_from_slice(&8u32.to_le_bytes());

        // IFD0: 2 entries (Make, ExifIFDPointer) -> 2 + 2*12 + 4 = 30 bytes (offset 8..38)
        let exif_ifd_offset: u32 = 38;
        v.extend_from_slice(&2u16.to_le_bytes());
        // Entry 1: Make (0x010F), ASCII(2), count=4, "SNY\0"
        v.extend_from_slice(&0x010Fu16.to_le_bytes());
        v.extend_from_slice(&2u16.to_le_bytes());
        v.extend_from_slice(&4u32.to_le_bytes());
        v.extend_from_slice(b"SNY\0");
        // Entry 2: ExifIFDPointer (0x8769), LONG(4), count=1, value = exif_ifd_offset
        v.extend_from_slice(&0x8769u16.to_le_bytes());
        v.extend_from_slice(&4u16.to_le_bytes());
        v.extend_from_slice(&1u32.to_le_bytes());
        v.extend_from_slice(&exif_ifd_offset.to_le_bytes());
        // Next IFD = 0
        v.extend_from_slice(&0u32.to_le_bytes());
        assert_eq!(v.len(), exif_ifd_offset as usize);

        // ExifIFD: 9 entries sorted by tag ID
        // 2 + 9*12 + 4 = 114 bytes -> data area starts at 38 + 114 = 152
        let bias_offset: u32 = exif_ifd_offset + 2 + 9 * 12 + 4;
        v.extend_from_slice(&9u16.to_le_bytes());

        let push_short = |buf: &mut Vec<u8>, tag: u16, val: u16| {
            buf.extend_from_slice(&tag.to_le_bytes());
            buf.extend_from_slice(&3u16.to_le_bytes()); // SHORT
            buf.extend_from_slice(&1u32.to_le_bytes());
            buf.extend_from_slice(&val.to_le_bytes());
            buf.extend_from_slice(&0u16.to_le_bytes());
        };
        let push_long = |buf: &mut Vec<u8>, tag: u16, val: u32| {
            buf.extend_from_slice(&tag.to_le_bytes());
            buf.extend_from_slice(&4u16.to_le_bytes()); // LONG
            buf.extend_from_slice(&1u32.to_le_bytes());
            buf.extend_from_slice(&val.to_le_bytes());
        };

        // 1. ExposureProgram (0x8822) = 3 (Aperture priority)
        push_short(&mut v, 0x8822, 3);
        // 2. ExposureBiasValue (0x9204), SRATIONAL(10), count=1, offset = bias_offset
        v.extend_from_slice(&0x9204u16.to_le_bytes());
        v.extend_from_slice(&10u16.to_le_bytes());
        v.extend_from_slice(&1u32.to_le_bytes());
        v.extend_from_slice(&bias_offset.to_le_bytes());
        // 3. MeteringMode (0x9207) = 5 (Pattern)
        push_short(&mut v, 0x9207, 5);
        // 4. Flash (0x9209) = 16 (Did not fire, compulsory flash suppression)
        push_short(&mut v, 0x9209, 16);
        // 5. ColorSpace (0xA001) = 1 (sRGB)
        push_short(&mut v, 0xA001, 1);
        // 6. PixelXDimension (0xA002) = 7008
        push_long(&mut v, 0xA002, 7008);
        // 7. PixelYDimension (0xA003) = 4672
        push_long(&mut v, 0xA003, 4672);
        // 8. WhiteBalance (0xA403) = 0 (Auto)
        push_short(&mut v, 0xA403, 0);
        // 9. FocalLengthIn35mmFilm (0xA405) = 50
        push_short(&mut v, 0xA405, 50);

        // Next IFD = 0
        v.extend_from_slice(&0u32.to_le_bytes());
        assert_eq!(v.len(), bias_offset as usize);

        // SRATIONAL value for ExposureBiasValue: -7 / 10 = -0.7 EV
        v.extend_from_slice(&(-7i32).to_le_bytes());
        v.extend_from_slice(&10i32.to_le_bytes());
        v
    }

    #[test]
    fn read_exif_extracts_all_extended_shooting_and_dimension_tags() {
        let dir = scratch("ext");
        let path = dir.join("sample.tif");
        std::fs::write(&path, full_exif_test_blob()).unwrap();

        let got = read_exif_metadata(&path).expect("should parse extended EXIF blob");
        assert_eq!(got.camera_make.as_deref(), Some("SNY"));
        assert_eq!(got.exposure_bias.as_deref(), Some("-0.7 EV"));
        assert!(
            got.metering_mode
                .as_deref()
                .map(|s| s.to_lowercase().contains("pattern"))
                .unwrap_or(false),
            "unexpected metering_mode: {:?}",
            got.metering_mode
        );
        assert!(
            got.white_balance
                .as_deref()
                .map(|s| s.to_lowercase().contains("auto"))
                .unwrap_or(false),
            "unexpected white_balance: {:?}",
            got.white_balance
        );
        assert!(
            got.flash.as_deref().map(|s| !s.is_empty()).unwrap_or(false),
            "unexpected flash: {:?}",
            got.flash
        );
        assert!(
            got.exposure_program
                .as_deref()
                .map(|s| s.to_lowercase().contains("aperture"))
                .unwrap_or(false),
            "unexpected exposure_program: {:?}",
            got.exposure_program
        );
        assert_eq!(got.focal_length_35mm.as_deref(), Some("50mm"));
        assert_eq!(got.color_space.as_deref(), Some("sRGB"));
        assert_eq!(got.pixel_width, Some(7008));
        assert_eq!(got.pixel_height, Some(4672));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn exif_data_deserializes_legacy_json_without_new_fields() {
        let legacy = r#"{
            "shutterSpeed": "1/500",
            "aperture": "f/2.8",
            "iso": "400",
            "focalLength": "50mm",
            "dateTime": "2024:06:15 10:00:00",
            "cameraMake": "SONY",
            "cameraModel": "ILCE-7M4",
            "lensModel": "FE 50mm F1.4 GM",
            "orientation": 1
        }"#;
        let parsed: ExifData =
            serde_json::from_str(legacy).expect("legacy ExifData must deserialize");
        assert_eq!(parsed.camera_model.as_deref(), Some("ILCE-7M4"));
        assert_eq!(parsed.exposure_bias, None);
        assert_eq!(parsed.metering_mode, None);
        assert_eq!(parsed.white_balance, None);
        assert_eq!(parsed.flash, None);
        assert_eq!(parsed.exposure_program, None);
        assert_eq!(parsed.focal_length_35mm, None);
        assert_eq!(parsed.color_space, None);
        assert_eq!(parsed.pixel_width, None);
        assert_eq!(parsed.pixel_height, None);
    }
}
