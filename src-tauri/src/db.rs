use crate::models::{
    builtin_lens_presets, AppSettings, ExternalEditorProfile, IptcTemplate, LensPreset,
    RecentFolderEntry, XmpInteropConfig,
};
use rusqlite::{params, params_from_iter, Connection};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct Database {
    conn: std::sync::Arc<Mutex<Connection>>,
}

/// 「常用手动镜头」预设的存储键（ADR-013）。
///
/// 刻意**不**并进 `AppSettings`：设置弹窗的保存是「打开时读全量 → 用户改 →
/// 整体写回」，而预设是在元数据弹窗里改的。两条写路径共用一份结构体，就会出现
/// 「设置页开着 → 去改预设 → 回来点保存 → 预设被旧值覆盖」的静默丢数据。
/// 独立键 + 独立命令之后，`save_settings` 只写它自己那 10 个键，永远碰不到这里。
pub const LENS_PRESETS_KEY: &str = "lens_presets";

/// IPTC 元数据模板的存储键（与 `lens_presets` 独立存储，避免与设置页写回互相覆盖）。
pub const IPTC_TEMPLATES_KEY: &str = "iptc_templates";

/// 保存前的清洗：去首尾空白、关键词去重、丢掉空名字项。
pub(crate) fn sanitize_iptc_templates(templates: &[IptcTemplate]) -> Vec<IptcTemplate> {
    templates
        .iter()
        .map(|t| {
            let mut seen = std::collections::HashSet::new();
            let keywords = t
                .keywords
                .iter()
                .map(|k| k.trim().to_string())
                .filter(|k| !k.is_empty() && seen.insert(k.to_lowercase()))
                .collect();
            IptcTemplate {
                id: t.id.trim().to_string(),
                name: t.name.trim().to_string(),
                keywords,
                caption: t.caption.trim().to_string(),
                headline: t.headline.trim().to_string(),
                creator: t.creator.trim().to_string(),
                copyright: t.copyright.trim().to_string(),
            }
        })
        .filter(|t| !t.name.is_empty())
        .collect()
}

/// 保存前的清洗（纯函数，save 与单测共用）：去首尾空白、丢掉没有名字的项。
///
/// 前端已经校验过一遍，这里再洗一次是因为后端不信任前端 —— 预设点一下会直接
/// 灌进「镜头型号」输入框，一条空名字的预设只会把用户已经填好的型号清空。
pub(crate) fn sanitize_lens_presets(presets: &[LensPreset]) -> Vec<LensPreset> {
    presets
        .iter()
        .map(|p| LensPreset {
            name: p.name.trim().to_string(),
            focal: p.focal.trim().to_string(),
            aperture: p.aperture.trim().to_string(),
        })
        .filter(|p| !p.name.is_empty())
        .collect()
}

/// 设置键值对（纯函数，供 save/load 与单测共用）。
pub(crate) fn settings_pairs(settings: &AppSettings) -> Vec<(&'static str, String)> {
    vec![
        ("default_jpg_folder", settings.default_jpg_folder.clone()),
        ("default_raw_folder", settings.default_raw_folder.clone()),
        ("photoshop_path", settings.photoshop_path.clone()),
        ("thumbnail_width", settings.thumbnail_width.to_string()),
        ("sort_order", settings.sort_order.clone()),
        ("sort_direction", settings.sort_direction.clone()),
        ("lumen_enabled", settings.lumen_enabled.to_string()),
        ("lumen_cli_path", settings.lumen_cli_path.clone()),
        ("lumen_expect_ai", settings.lumen_expect_ai.to_string()),
        ("tone_auto_save", settings.tone_auto_save.to_string()),
        ("shortcut_preset", settings.shortcut_preset.clone()),
        (
            "include_subfolders",
            settings.include_subfolders.to_string(),
        ),
        (
            "recent_folders",
            serde_json::to_string(&settings.recent_folders).unwrap_or_else(|_| "[]".to_string()),
        ),
        (
            "external_editors",
            serde_json::to_string(&settings.external_editors).unwrap_or_else(|_| "[]".to_string()),
        ),
        (
            "xmp_interop",
            serde_json::to_string(&settings.xmp_interop).unwrap_or_else(|_| "{}".to_string()),
        ),
    ]
}

/// 把单个 (key, value) 应用回 AppSettings（纯函数，load 与单测共用）。
///
/// 旧库没有 lumen 两个键 → 保持默认（关闭/空路径），零迁移风险。
pub(crate) fn apply_setting(settings: &mut AppSettings, key: &str, value: &str) {
    match key {
        "default_jpg_folder" => settings.default_jpg_folder = value.to_string(),
        "default_raw_folder" => settings.default_raw_folder = value.to_string(),
        "photoshop_path" => settings.photoshop_path = value.to_string(),
        "thumbnail_width" => {
            if let Ok(w) = value.parse::<u32>() {
                settings.thumbnail_width = w;
            }
        }
        "sort_order" => settings.sort_order = value.to_string(),
        "sort_direction" => {
            if matches!(value, "asc" | "desc") {
                settings.sort_direction = value.to_string();
            }
        }
        "lumen_enabled" => settings.lumen_enabled = value == "true",
        "lumen_cli_path" => settings.lumen_cli_path = value.to_string(),
        "lumen_expect_ai" => settings.lumen_expect_ai = value == "true",
        // issue #67：默认是**开**，所以不能沿用 `value == "true"` —— 那会把
        // 垃圾值（"yes" / 空串）误判成「用户主动关闭」。只接受明确的布尔字面量。
        "tone_auto_save" => {
            if let Ok(v) = value.parse::<bool>() {
                settings.tone_auto_save = v;
            }
        }
        "shortcut_preset" => {
            if matches!(value, "left_hand" | "lightroom_classic") {
                settings.shortcut_preset = value.to_string();
            }
        }
        "include_subfolders" => {
            if let Ok(v) = value.parse::<bool>() {
                settings.include_subfolders = v;
            }
        }
        "recent_folders" => {
            if let Ok(entries) = serde_json::from_str::<Vec<RecentFolderEntry>>(value) {
                settings.recent_folders = entries;
            }
        }
        "external_editors" => {
            if let Ok(editors) = serde_json::from_str::<Vec<ExternalEditorProfile>>(value) {
                settings.external_editors = editors;
            }
        }
        "xmp_interop" => {
            if let Ok(interop) = serde_json::from_str::<XmpInteropConfig>(value) {
                settings.xmp_interop = interop;
            }
        }
        _ => {}
    }
}

/// 一次外部改动的检测游标（FR-08）。
///
/// 语义是「上次读这个侧边栏时，它长什么样」。刷新时先 stat 拿 mtime：
/// 与这里一致就**一个字节都不读**（10k 张的增量全靠这一条），不一致才读内容，
/// 再与这里的 `rating/flag/label` 比 —— 内容没变（外部只是重新保存了一次）就
/// 只更新 mtime，不打扰界面。
///
/// 它**不是**真值：真值是 XMP 本身。这里只是「我上次看到的样子」。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct XmpCursor {
    pub sidecar_path: String,
    /// 毫秒级 mtime。用秒会在「同一秒内两次写」时漏掉改动。
    pub mtime_ms: i64,
    pub rating: u8,
    pub flag: String,
    pub label: String,
    /// 上次看到的「是否经 ACR/PS 精修」（issue #200）。只用于判断要不要推一条更新，
    /// **不参与冲突判定** —— 它不是用户的评级意图。
    pub retouched: bool,
}

/// 一条尚未落盘的写入意图（FR-03）。
///
/// 只描述「用户做过什么、还没写进磁盘」，不参与任何读取判定。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingWrite {
    pub photo_path: String,
    pub rating: u8,
    pub flag: String,
    /// 色标（`""` = 无色标）。与 rating/flag 一起整组回放。
    pub label: String,
    /// 配对 JPG 路径（issue #206）：写游标判 `.acr` 时两侧都看。`None` = 只看主路径。
    pub jpg_path: Option<String>,
    /// 用户做这次改动的时间（Unix 秒）。回放时据此判断侧边栏是否被外部改过。
    pub updated_at: i64,
}

const PENDING_XMP_SELECT_COLS: &str = "photo_path, rating, flag, label, jpg_path, updated_at";
const XMP_CURSOR_SELECT_COLS: &str = "sidecar_path, mtime_ms, rating, flag, label, retouched";
const UPSERT_XMP_CURSOR_SQL: &str =
    "INSERT INTO xmp_cursor (sidecar_path, mtime_ms, rating, flag, label, retouched, seen_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(sidecar_path) DO UPDATE SET
        mtime_ms = ?2, rating = ?3, flag = ?4, label = ?5, retouched = ?6, seen_at = ?7";
const DELETE_XMP_CURSOR_SQL: &str = "DELETE FROM xmp_cursor WHERE sidecar_path = ?1";

fn row_to_pending_write(row: &rusqlite::Row<'_>) -> rusqlite::Result<PendingWrite> {
    Ok(PendingWrite {
        photo_path: row.get::<_, String>(0)?,
        rating: row.get::<_, i64>(1)?.max(0) as u8,
        flag: row.get::<_, String>(2)?,
        label: row.get::<_, String>(3)?,
        jpg_path: row.get::<_, Option<String>>(4)?,
        updated_at: row.get::<_, i64>(5)?,
    })
}

fn row_to_xmp_cursor(row: &rusqlite::Row<'_>) -> rusqlite::Result<XmpCursor> {
    Ok(XmpCursor {
        sidecar_path: row.get::<_, String>(0)?,
        mtime_ms: row.get::<_, i64>(1)?,
        rating: row.get::<_, i64>(2)?.max(0) as u8,
        flag: row.get::<_, String>(3)?,
        label: row.get::<_, String>(4)?,
        retouched: row.get::<_, i64>(5).unwrap_or(0) != 0,
    })
}

fn exec_upsert_xmp_cursor(
    stmt: &mut rusqlite::Statement<'_>,
    cursor: &XmpCursor,
    seen_at: i64,
) -> rusqlite::Result<usize> {
    stmt.execute(params![
        cursor.sidecar_path,
        cursor.mtime_ms,
        cursor.rating as i64,
        cursor.flag,
        cursor.label,
        cursor.retouched as i64,
        seen_at
    ])
}

impl Clone for Database {
    fn clone(&self) -> Self {
        Self {
            conn: std::sync::Arc::clone(&self.conn),
        }
    }
}

impl Database {
    pub fn new() -> Result<Self, String> {
        Self::open(&get_db_path())
    }

    /// 打开指定路径的库。测试用独立临时库，避免污染用户真实的 `gallery_culling.db`。
    pub fn open(db_path: &Path) -> Result<Self, String> {
        let conn = Connection::open(db_path)
            .map_err(|e| format!("打开数据库失败 ({}): {}", db_path.display(), e))?;

        // Initialize tables
        conn.execute(
            "CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )",
            [],
        )
        .map_err(|e| format!("创建 settings 表失败: {}", e))?;

        // Rating sync cursor: host has no rating timestamps, so incremental sync and
        // conflict detection need explicit bookkeeping (glue report C §3).
        conn.execute(
            "CREATE TABLE IF NOT EXISTS rating_sync (
                photo_path    TEXT PRIMARY KEY,
                rating        INTEGER NOT NULL,
                flag          TEXT NOT NULL,
                source        TEXT NOT NULL,
                sidecar_mtime INTEGER NOT NULL,
                synced_at     INTEGER NOT NULL
            )",
            [],
        )
        .map_err(|e| format!("创建 rating_sync 表失败: {}", e))?;

        conn.execute(
            "CREATE TABLE IF NOT EXISTS sessions (
                jpg_folder TEXT PRIMARY KEY,
                raw_folder TEXT,
                last_index INTEGER,
                sort_order TEXT,
                updated_at INTEGER
            )",
            [],
        )
        .map_err(|e| format!("创建 sessions 表失败: {}", e))?;

        // 待写盘意图（FR-03）：评级先落这张表，再异步写 XMP。
        //
        // 它**不是**第二份真值 —— XMP / `.gallerycull.json` 才是。这里只记录
        // 「用户已经做过、但还没落盘」的意图，写成功即删；任何读路径都不读它。
        conn.execute(
            "CREATE TABLE IF NOT EXISTS pending_xmp (
                photo_path TEXT PRIMARY KEY,
                rating     INTEGER NOT NULL,
                flag       TEXT NOT NULL,
                label      TEXT NOT NULL DEFAULT '',
                jpg_path   TEXT,
                updated_at INTEGER NOT NULL
            )",
            [],
        )
        .map_err(|e| format!("创建 pending_xmp 表失败: {}", e))?;

        // 旧库补列：`CREATE TABLE IF NOT EXISTS` 对已存在的表是空操作，不会补列。
        // 色标是后加的字段，升级用户的库里没有它 —— 显式检查后再 ALTER。
        ensure_column(&conn, "pending_xmp", "label", "TEXT NOT NULL DEFAULT ''")?;
        // 配对 JPG 路径（issue #206）同样是后加列，老库靠这条补，不炸读游标。
        ensure_column(&conn, "pending_xmp", "jpg_path", "TEXT")?;

        // XMP 增量游标（FR-08）：每个侧边栏一行，记录上次读到的 mtime 与三项状态。
        // 主键是**侧边栏路径**而不是照片路径：同一个 base_name 在 JPG / RAW 两侧
        // 可能各有一份 sidecar，两份的 mtime 各自独立变化。
        conn.execute(
            "CREATE TABLE IF NOT EXISTS xmp_cursor (
                sidecar_path TEXT PRIMARY KEY,
                mtime_ms     INTEGER NOT NULL,
                rating       INTEGER NOT NULL,
                flag         TEXT NOT NULL,
                label        TEXT NOT NULL DEFAULT '',
                retouched    INTEGER NOT NULL DEFAULT 0,
                seen_at      INTEGER NOT NULL
            )",
            [],
        )
        .map_err(|e| format!("创建 xmp_cursor 表失败: {}", e))?;

        // 老库补列（issue #200）：`CREATE TABLE IF NOT EXISTS` 对已存在的表是空操作。
        ensure_column(&conn, "xmp_cursor", "retouched", "INTEGER NOT NULL DEFAULT 0")?;

        Ok(Self {
            conn: std::sync::Arc::new(Mutex::new(conn)),
        })
    }

    pub fn load_settings(&self) -> Result<AppSettings, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut settings = AppSettings::default();

        let mut stmt = conn
            .prepare("SELECT key, value FROM settings")
            .map_err(|e| e.to_string())?;

        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;

        let mut has_sort_direction = false;
        for row in rows.flatten() {
            if row.0 == "sort_direction" {
                has_sort_direction = true;
            }
            apply_setting(&mut settings, &row.0, &row.1);
        }

        // 老库没有 sort_direction 键：星级排序原先固定降序，其余键升序，避免升级后星级翻成升序。
        if !has_sort_direction {
            settings.sort_direction = if settings.sort_order == "rating" {
                "desc".to_string()
            } else {
                "asc".to_string()
            };
        }

        Ok(settings)
    }

    pub fn save_settings(&self, settings: &AppSettings) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;

        let pairs = settings_pairs(settings);

        for (k, v) in pairs {
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = ?2",
                params![k, v],
            )
            .map_err(|e| format!("保存设置 '{}' 失败: {}", k, e))?;
        }

        Ok(())
    }

    /// 读取用户自定义的镜头预设（ADR-013）。
    ///
    /// 三种状态的区分就是这段代码的全部意义：
    /// - **键不存在** = 从没自定义过 → 出厂 6 条（老库升级零感知）；
    /// - **键存在**（含 `[]`）= 用户维护过 → 原样返回。删空就是空，
    ///   绝不能「顺手补回默认值」，否则删了又自己长出来；
    /// - **JSON 损坏** → 出厂 6 条，且**不回写**：坏值留在库里等下次保存覆盖。
    ///   读路径只读，是「一次读失败不能把用户数据抹掉」的底线。
    pub fn load_lens_presets(&self) -> Result<Vec<LensPreset>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT value FROM settings WHERE key = ?1")
            .map_err(|e| e.to_string())?;
        let raw = stmt
            .query_row(params![LENS_PRESETS_KEY], |row| row.get::<_, String>(0))
            .ok();

        Ok(match raw {
            None => builtin_lens_presets(),
            Some(json) => serde_json::from_str::<Vec<LensPreset>>(&json)
                .unwrap_or_else(|_| builtin_lens_presets()),
        })
    }

    /// 覆盖写入镜头预设（ADR-013）。空切片是合法值：那代表用户把列表删空了。
    pub fn save_lens_presets(&self, presets: &[LensPreset]) -> Result<(), String> {
        let clean = sanitize_lens_presets(presets);
        let json =
            serde_json::to_string(&clean).map_err(|e| format!("序列化镜头预设失败: {}", e))?;

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = ?2",
            params![LENS_PRESETS_KEY, json],
        )
        .map_err(|e| format!("保存镜头预设失败: {}", e))?;

        Ok(())
    }

    /// 读取用户保存的 IPTC 元数据模板列表。缺键或损坏时返回空列表。
    pub fn load_iptc_templates(&self) -> Result<Vec<IptcTemplate>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare("SELECT value FROM settings WHERE key = ?1")
            .map_err(|e| e.to_string())?;
        let raw = stmt
            .query_row(params![IPTC_TEMPLATES_KEY], |row| row.get::<_, String>(0))
            .ok();

        Ok(match raw {
            None => Vec::new(),
            Some(json) => serde_json::from_str::<Vec<IptcTemplate>>(&json).unwrap_or_default(),
        })
    }

    /// 覆盖写入 IPTC 元数据模板列表。
    pub fn save_iptc_templates(&self, templates: &[IptcTemplate]) -> Result<(), String> {
        let clean = sanitize_iptc_templates(templates);
        let json = serde_json::to_string(&clean)
            .map_err(|e| format!("序列化 IPTC 模板失败: {}", e))?;

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = ?2",
            params![IPTC_TEMPLATES_KEY, json],
        )
        .map_err(|e| format!("保存 IPTC 模板失败: {}", e))?;

        Ok(())
    }

    /// 在单个 SQLite 事务中原子更新 `rating_sync`、`pending_xmp`、`xmp_cursor` 中的文件路径。
    ///
    /// 采用两阶段临时键，避免 `A <-> B` 互换重命名触发主键唯一约束冲突。
    pub fn remap_paths_in_transaction(&self, pairs: &[(String, String)]) -> Result<(), String> {
        if pairs.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn
            .transaction()
            .map_err(|e| format!("开启路径更新事务失败: {}", e))?;

        let tmp_prefix = format!("__gc_rename_tmp_{}__", now_secs());

        // Phase 1: old -> tmp
        for (idx, (old_path, _)) in pairs.iter().enumerate() {
            let tmp_key = format!("{}{}_{}", tmp_prefix, idx, old_path);
            tx.execute(
                "UPDATE rating_sync SET photo_path = ?1 WHERE photo_path = ?2",
                params![tmp_key, old_path],
            )
            .map_err(|e| format!("更新 rating_sync 暂存键失败: {}", e))?;
            tx.execute(
                "UPDATE pending_xmp SET photo_path = ?1 WHERE photo_path = ?2",
                params![tmp_key, old_path],
            )
            .map_err(|e| format!("更新 pending_xmp 暂存键失败: {}", e))?;
            tx.execute(
                "UPDATE pending_xmp SET jpg_path = ?1 WHERE jpg_path = ?2",
                params![tmp_key, old_path],
            )
            .map_err(|e| format!("更新 pending_xmp.jpg_path 暂存键失败: {}", e))?;
            tx.execute(
                "UPDATE xmp_cursor SET sidecar_path = ?1 WHERE sidecar_path = ?2",
                params![tmp_key, old_path],
            )
            .map_err(|e| format!("更新 xmp_cursor 暂存键失败: {}", e))?;
        }

        // Phase 2: tmp -> new
        for (idx, (old_path, new_path)) in pairs.iter().enumerate() {
            let tmp_key = format!("{}{}_{}", tmp_prefix, idx, old_path);
            tx.execute(
                "UPDATE rating_sync SET photo_path = ?1 WHERE photo_path = ?2",
                params![new_path, tmp_key],
            )
            .map_err(|e| format!("提交 rating_sync 路径失败: {}", e))?;
            tx.execute(
                "UPDATE pending_xmp SET photo_path = ?1 WHERE photo_path = ?2",
                params![new_path, tmp_key],
            )
            .map_err(|e| format!("提交 pending_xmp 路径失败: {}", e))?;
            tx.execute(
                "UPDATE pending_xmp SET jpg_path = ?1 WHERE jpg_path = ?2",
                params![new_path, tmp_key],
            )
            .map_err(|e| format!("提交 pending_xmp.jpg_path 路径失败: {}", e))?;
            tx.execute(
                "UPDATE xmp_cursor SET sidecar_path = ?1 WHERE sidecar_path = ?2",
                params![new_path, tmp_key],
            )
            .map_err(|e| format!("提交 xmp_cursor 路径失败: {}", e))?;
        }

        tx.commit()
            .map_err(|e| format!("提交路径更新事务失败: {}", e))?;
        Ok(())
    }

    /// 记录一次评级同步（upsert 游标）。
    pub fn upsert_rating_sync(
        &self,
        photo_path: &str,
        rating: u8,
        flag: &str,
        source: &str,
        sidecar_mtime: i64,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let now = now_secs();
        conn.execute(
            "INSERT INTO rating_sync (photo_path, rating, flag, source, sidecar_mtime, synced_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(photo_path) DO UPDATE SET
                rating = ?2, flag = ?3, source = ?4, sidecar_mtime = ?5, synced_at = ?6",
            params![photo_path, rating as i64, flag, source, sidecar_mtime, now],
        )
        .map_err(|e| format!("记录评级同步失败: {}", e))?;
        Ok(())
    }

    /// 查询某张照片的同步游标。
    pub fn lookup_rating_sync(
        &self,
        photo_path: &str,
    ) -> Result<Option<(u8, String, String, i64)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT rating, flag, source, sidecar_mtime FROM rating_sync WHERE photo_path = ?1",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map(params![photo_path], |row| {
                Ok((
                    row.get::<_, i64>(0)? as u8,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        Ok(rows.next().and_then(|r| r.ok()))
    }

    /// 清空同步游标（引擎关闭时）。
    pub fn clear_rating_sync(&self) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM rating_sync", [])
            .map_err(|e| format!("清空评级同步失败: {}", e))?;
        Ok(())
    }

    /// 记下一次待写盘意图。同一张照片只保留最新一条。
    ///
    /// 调用方必须在**发起写盘之前**调用它：这一行是「用户确实改过」的唯一证据，
    /// 写盘失败或进程被杀时靠它回放。
    pub fn enqueue_pending(
        &self,
        photo_path: &str,
        rating: u8,
        flag: &str,
        label: &str,
        updated_at: i64,
        jpg_path: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO pending_xmp (photo_path, rating, flag, label, jpg_path, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(photo_path) DO UPDATE SET
                rating = ?2, flag = ?3, label = ?4, jpg_path = ?5, updated_at = ?6",
            params![photo_path, rating as i64, flag, label, jpg_path, updated_at],
        )
        .map_err(|e| format!("记录待写盘标记失败: {}", e))?;
        Ok(())
    }

    /// 读出全部待写盘意图（启动回放用）。
    pub fn list_pending(&self) -> Result<Vec<PendingWrite>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {PENDING_XMP_SELECT_COLS} FROM pending_xmp"
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], row_to_pending_write)
            .map_err(|e| e.to_string())?;
        Ok(rows.flatten().collect())
    }

    /// 读出单张照片的待写盘意图（刷新时的冲突判定用）。
    ///
    /// 与 `list_pending` 分开：刷新一次要问 10k 次「这张有没有未同步意图」，
    /// 每次都全表扫一遍是不可接受的。
    pub fn lookup_pending(&self, photo_path: &str) -> Result<Option<PendingWrite>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {PENDING_XMP_SELECT_COLS} FROM pending_xmp WHERE photo_path = ?1"
            ))
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map(params![photo_path], row_to_pending_write)
            .map_err(|e| e.to_string())?;
        Ok(rows.next().and_then(|r| r.ok()))
    }

    /// 落盘成功后删除意图。
    pub fn delete_pending(&self, photo_path: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM pending_xmp WHERE photo_path = ?1",
            params![photo_path],
        )
        .map_err(|e| format!("删除待写盘记录失败: {}", e))?;
        Ok(())
    }

    /// 待写盘条数（诊断与测试用）。
    pub fn count_pending(&self) -> Result<usize, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM pending_xmp", [], |row| row.get(0))
            .map_err(|e| e.to_string())?;
        Ok(n.max(0) as usize)
    }

    /// 记下一次「我看到了什么」（FR-08）。同一侧边栏只保留最新一行。
    pub fn upsert_xmp_cursor(&self, cursor: &XmpCursor) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(UPSERT_XMP_CURSOR_SQL)
            .map_err(|e| format!("记录 XMP 游标失败: {}", e))?;
        exec_upsert_xmp_cursor(&mut stmt, cursor, now_secs())
            .map_err(|e| format!("记录 XMP 游标失败: {}", e))?;
        Ok(())
    }

    /// 批量写游标（扫描收尾用）：**必须在一个事务里**。
    ///
    /// 逐条 `execute` 每次都会提交并 fsync，10k 张会让扫描收尾多花数秒 ——
    /// 这是「扫描完卡一下」的典型来源。
    pub fn upsert_xmp_cursors(&self, cursors: &[XmpCursor]) -> Result<(), String> {
        if cursors.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| format!("开启游标事务失败: {}", e))?;
        let now = now_secs();
        {
            let mut stmt = tx
                .prepare(UPSERT_XMP_CURSOR_SQL)
                .map_err(|e| format!("准备写入 XMP 游标语句失败: {}", e))?;
            for cursor in cursors {
                exec_upsert_xmp_cursor(&mut stmt, cursor, now)
                    .map_err(|e| format!("写入 XMP 游标失败（{}）: {}", cursor.sidecar_path, e))?;
            }
        }
        tx.commit()
            .map_err(|e| format!("提交游标事务失败: {}", e))?;
        Ok(())
    }

    /// 查询某个侧边栏的游标。没有记录 = 从未读过它。
    pub fn lookup_xmp_cursor(&self, sidecar_path: &str) -> Result<Option<XmpCursor>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {XMP_CURSOR_SELECT_COLS} FROM xmp_cursor WHERE sidecar_path = ?1"
            ))
            .map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map(params![sidecar_path], row_to_xmp_cursor)
            .map_err(|e| e.to_string())?;
        Ok(rows.next().and_then(|r| r.ok()))
    }

    /// 批量查询多个侧边栏的游标：只持一次连接锁，按 500 条分片执行 `IN` 查询。
    ///
    /// 供 `xmprefresh::refresh` 在进入主循环前一次性预取，消除 10k 张时的 N+1 锁竞争与
    /// 重复 `prepare` 开销。
    pub fn lookup_xmp_cursors<S: AsRef<str>>(
        &self,
        sidecar_paths: &[S],
    ) -> Result<HashMap<String, XmpCursor>, String> {
        if sidecar_paths.is_empty() {
            return Ok(HashMap::new());
        }
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut cursors = HashMap::new();

        for chunk in sidecar_paths.chunks(XMP_CURSOR_LOOKUP_CHUNK_SIZE) {
            let placeholders = vec!["?"; chunk.len()].join(", ");
            let sql = format!(
                "SELECT {XMP_CURSOR_SELECT_COLS} FROM xmp_cursor WHERE sidecar_path IN ({placeholders})"
            );
            let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(
                    params_from_iter(chunk.iter().map(AsRef::as_ref)),
                    row_to_xmp_cursor,
                )
                .map_err(|e| e.to_string())?;

            for row in rows {
                let cursor = row.map_err(|e| e.to_string())?;
                cursors.insert(cursor.sidecar_path.clone(), cursor);
            }
        }

        Ok(cursors)
    }

    /// 侧边栏已消失时清掉游标：留着会让每次刷新都重复判一次「外部删除」。
    pub fn delete_xmp_cursor(&self, sidecar_path: &str) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(DELETE_XMP_CURSOR_SQL, params![sidecar_path])
            .map_err(|e| format!("删除 XMP 游标失败: {}", e))?;
        Ok(())
    }

    /// 批量提交一次 XMP 刷新的全部库改动（删 pending + 写游标 + 删游标）：**单事务 + 预编译语句**。
    ///
    /// 与 `upsert_xmp_cursors` 同理：刷新主循环里逐行自动提交会在首刷或批量改动时触发
    /// 数百/数千次 fsync，卡住主流程且长时间争抢连接锁。全部先在无锁评估阶段收集，
    /// 最后一次性落盘。
    /// 注意 `pending_deletes` 传入的是刷新时读到的完整快照：只删除内容与时间戳仍与快照
    /// 完全一致的那一行（compare-and-delete），防止把刷新中途用户新打分的意图误删。
    pub fn apply_xmp_refresh_batch(
        &self,
        pending_deletes: &[PendingWrite],
        cursor_upserts: &[XmpCursor],
        cursor_deletes: &[String],
    ) -> Result<(), String> {
        if pending_deletes.is_empty() && cursor_upserts.is_empty() && cursor_deletes.is_empty() {
            return Ok(());
        }

        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| format!("开启刷新批次事务失败: {}", e))?;

        if !pending_deletes.is_empty() {
            let mut stmt = tx
                .prepare(
                    "DELETE FROM pending_xmp
                     WHERE photo_path = ?1 AND rating = ?2 AND flag = ?3 AND label = ?4 AND updated_at = ?5",
                )
                .map_err(|e| format!("准备删除待写盘语句失败: {}", e))?;
            for p in pending_deletes {
                stmt.execute(params![
                    &p.photo_path,
                    p.rating as i64,
                    &p.flag,
                    &p.label,
                    p.updated_at
                ])
                .map_err(|e| format!("删除待写盘记录失败（{}）: {}", p.photo_path, e))?;
            }
        }

        if !cursor_upserts.is_empty() {
            let now = now_secs();
            let mut stmt = tx
                .prepare(UPSERT_XMP_CURSOR_SQL)
                .map_err(|e| format!("准备写入 XMP 游标语句失败: {}", e))?;
            for cursor in cursor_upserts {
                exec_upsert_xmp_cursor(&mut stmt, cursor, now)
                    .map_err(|e| format!("写入 XMP 游标失败（{}）: {}", cursor.sidecar_path, e))?;
            }
        }

        if !cursor_deletes.is_empty() {
            let mut stmt = tx
                .prepare(DELETE_XMP_CURSOR_SQL)
                .map_err(|e| format!("准备删除 XMP 游标语句失败: {}", e))?;
            for sidecar_path in cursor_deletes {
                stmt.execute(params![sidecar_path])
                    .map_err(|e| format!("删除 XMP 游标失败（{}）: {}", sidecar_path, e))?;
            }
        }

        tx.commit()
            .map_err(|e| format!("提交刷新批次事务失败: {}", e))?;
        Ok(())
    }

    pub fn save_session(
        &self,
        jpg_folder: &str,
        raw_folder: &str,
        last_index: usize,
        sort_order: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let now = now_secs() as u64;
        // issue #108 PK：save/load 同一 canonical key（斜杠/大小写/末尾斜杠互通），
        // 与前端 `normalizeDir` 同口径。
        let key = normalize_session_key(jpg_folder);

        conn.execute(
            "INSERT INTO sessions (jpg_folder, raw_folder, last_index, sort_order, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(jpg_folder) DO UPDATE SET
                raw_folder = ?2,
                last_index = ?3,
                sort_order = ?4,
                updated_at = ?5",
            params![key, raw_folder, last_index as i64, sort_order, now as i64],
        )
        .map_err(|e| format!("保存会话失败: {}", e))?;

        Ok(())
    }

    pub fn load_session(&self, jpg_folder: &str) -> Result<Option<(usize, String)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let key = normalize_session_key(jpg_folder);
        let mut stmt = conn
            .prepare("SELECT last_index, sort_order FROM sessions WHERE jpg_folder = ?1")
            .map_err(|e| e.to_string())?;

        let mut rows = stmt.query(params![key]).map_err(|e| e.to_string())?;

        if let Some(row) = rows.next().map_err(|e| e.to_string())? {
            let last_index: i64 = row.get(0).unwrap_or(0);
            let sort_order: String = row.get(1).unwrap_or_else(|_| "time_filename".to_string());
            Ok(Some((last_index.max(0) as usize, sort_order)))
        } else {
            Ok(None)
        }
    }
}

/// 会话键归一化（issue #108 PK）：`save`/`load` 同口径。
///
/// 与前端 `normalizeDir`（`src/utils/pathNormalize.ts:13-14`）一致：`/ \+$/` 去尾、
/// `\` → `/`、小写。Windows 下 `D:\shoot\JPG`、`D:/shoot/JPG/`、`d:/shoot/jpg`
/// 是同一目录，精确字符串等值会漏读 → 回退第一张。根目录（`/`）退化为 `/` 而非空串。
fn normalize_session_key(folder: &str) -> String {
    let trimmed = folder.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let no_trailing = trimmed.trim_end_matches(['/', '\\']);
    if no_trailing.is_empty() {
        return "/".to_string();
    }
    no_trailing.replace('\\', "/").to_lowercase()
}

/// 给已存在的表补一列（幂等）。
///
/// 只用于本模块内的**字面量**表名/列名 —— 不做任何转义，也不接受外部输入。
fn ensure_column(conn: &Connection, table: &str, column: &str, decl: &str) -> Result<(), String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({})", table))
        .map_err(|e| format!("读取表结构失败（{}）: {}", table, e))?;
    let exists = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| format!("读取表结构失败（{}）: {}", table, e))?
        .flatten()
        .any(|name| name.eq_ignore_ascii_case(column));
    if exists {
        return Ok(());
    }
    conn.execute(
        &format!("ALTER TABLE {} ADD COLUMN {} {}", table, column, decl),
        [],
    )
    .map_err(|e| format!("为 {}.{} 补列失败: {}", table, column, e))?;
    Ok(())
}

/// 批量 `IN (...)` 游标查询的单片上限：远低于 SQLite 默认 999 / 32766 变量上限，
/// 跨平台安全，同时把 10,000 张压缩到 20 次查询且只持一次锁。
const XMP_CURSOR_LOOKUP_CHUNK_SIZE: usize = 500;

/// 数据目录覆盖口子（issue #81，issue #98 沿用）。
///
/// 只给 dev / e2e 用：真窗口 e2e 默认会落在 `tauri dev` 的 cwd（`src-tauri`），
/// 于是测试直接读写开发库 —— 用户的「上次目录 / 上次会话 / 旧评级旗标」会污染
/// 场景，场景跑完又会把夹具路径写回用户库。设置这个变量后，库改到指定目录的
/// `gallery_culling.db`，e2e 每次起一份空库即可。
/// **未设置时（issue #98）落到用户 home 下的固定目录**，不再随 cwd 流浪。
pub const DATA_DIR_ENV: &str = "GALLERY_DATA_DIR";

const DB_FILE_NAME: &str = "gallery_culling.db";

/// 用户 home 下的应用数据子目录（issue #98）。
///
/// 遵循 issue 修复候选的 `%USERPROFILE%\.galleryculling\`：配置库固定落在这里，
/// 与安装目录 / 启动 cwd 无关，重装换目录后仍能读到原设置。
const APP_DATA_SUBDIR: &str = ".galleryculling";

/// 取用户 home 目录（零新依赖）。
///
/// Windows 用 `USERPROFILE`，其它平台 / 无 `USERPROFILE` 时用 `HOME`；空串按
/// 「取不到」处理。刻意不引入 `dirs`：`Database::new()` 在 `.setup()` 之前调用
/// （`lib.rs:29`），此刻没有 `AppHandle`，拿不到 Tauri `PathResolver`；沿用
/// `lumen/engine.rs:184` 的环境变量口径即可。
pub(crate) fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

fn get_db_path() -> PathBuf {
    // 不再用 OpenOptions::create(true) 探测 cwd 可写性：那样会在 cwd 留下
    // 0 字节的 gallery_culling.db（issue #81 的教训），且默认落点本就与 cwd 无关。
    let data_dir = std::env::var_os(DATA_DIR_ENV)
        .map(PathBuf::from)
        .filter(|d| !d.as_os_str().is_empty());
    let home_dir = user_home_dir();
    let path = resolve_db_path(data_dir.clone(), home_dir.clone());

    // 一次性迁移：只有走默认 home 分支（未设 / 空串覆盖、home 可用）才把 cwd 旧库
    // 复制过去。设置了 GALLERY_DATA_DIR 时绝不迁移 —— 否则会把用户真实库灌进
    // e2e 隔离目录，违反 issue #81 的数据隔离契约。
    if data_dir.is_none() && home_dir.is_some() {
        migrate_legacy_db(&path, &PathBuf::from(DB_FILE_NAME));
    }
    path
}

/// 一次性迁移旧库（issue #98）：home 库不存在且 cwd 旧库存在时复制过去。
///
/// 只复制、不移动、不覆盖、不删源；失败只警告不阻断启动 —— 最坏情况是老用户
/// 这次以空库启动，配置仍在 cwd 旧库里，数据不丢。
fn migrate_legacy_db(target: &Path, legacy: &Path) {
    if target.exists() || !legacy.is_file() {
        return;
    }
    if let Some(parent) = target.parent() {
        if let Err(e) = std::fs::create_dir_all(parent) {
            eprintln!(
                "迁移旧配置库：创建目标目录失败（{}）：{}",
                parent.display(),
                e
            );
            return;
        }
    }
    match std::fs::copy(legacy, target) {
        Ok(_) => eprintln!("已把旧配置库迁移到 {}（源保留）", target.display()),
        Err(e) => eprintln!(
            "迁移旧配置库失败（{} -> {}）：{}，将使用空库启动",
            legacy.display(),
            target.display(),
            e
        ),
    }
}

/// 纯路径决策（issue #98）：
/// - `data_dir` 非空 → 覆盖优先（issue #81 e2e 隔离）：`create_dir_all` 后直接返回
///   `dir/DB_FILE_NAME`，**不回落**用户库 —— 隔离失败必须响亮；
/// - 否则 → 用户 home 下的固定目录 `home/.galleryculling/gallery_culling.db`；
/// - `home_dir` 取不到（极端环境）→ `temp_dir()` 兜底，与 cwd 可写性无关。
///
/// home 由调用方传入（便于单测、不硬编码盘符）。两个分支都在返回前确保父目录
/// 存在，否则 `Connection::open` 建不了库；建目录失败只警告不阻断。
fn resolve_db_path(data_dir: Option<PathBuf>, home_dir: Option<PathBuf>) -> PathBuf {
    if let Some(dir) = data_dir.filter(|d| !d.as_os_str().is_empty()) {
        if let Err(e) = std::fs::create_dir_all(&dir) {
            eprintln!("创建数据目录失败（{}）：{}", dir.display(), e);
        }
        return dir.join(DB_FILE_NAME);
    }
    match home_dir {
        Some(home) => {
            let dir = home.join(APP_DATA_SUBDIR);
            if let Err(e) = std::fs::create_dir_all(&dir) {
                eprintln!("创建用户数据目录失败（{}）：{}", dir.display(), e);
            }
            dir.join(DB_FILE_NAME)
        }
        None => std::env::temp_dir().join(DB_FILE_NAME),
    }
}

/// 当前 Unix 秒。写盘意图的时间戳与侧边栏 mtime 用同一把尺子。
/// 哨兵 0（issue #139：实现收敛到 clock，哨兵由调用方传入）。
pub fn now_secs() -> i64 {
    crate::clock::now_secs_i64()
}

/// 哨兵 -1（issue #139）：「取不到」与真实 epoch 0 必须可区分 —— syncqueue
/// 回放靠 `> updated_at`、lumen 同步靠 `> 0`，改成 0 会破坏判据。
pub fn file_mtime_secs(path: &Path) -> i64 {
    crate::clock::mtime_i64(
        crate::clock::MtimeInput::Path(path),
        crate::clock::MtimeUnit::Secs,
        -1,
    )
}

/// 毫秒级 mtime（FR-08 的增量游标用）。
///
/// 秒级不够：同一秒内「外部写一次 → 我们刷新一次 → 外部再写一次」时，两次
/// mtime 会被截断成同一个值，第二次改动就被静默跳过了。
/// 哨兵 None（issue #139：实现收敛到 clock，哨兵即 None 本身）。
pub fn file_mtime_ms(path: &Path) -> Option<i64> {
    crate::clock::mtime_opt_i64(
        crate::clock::MtimeInput::Path(path),
        crate::clock::MtimeUnit::Millis,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 每个用例独立临时库：测试并行跑，共用一个文件会互相踩。
    fn temp_db(tag: &str) -> (Database, PathBuf) {
        let path = std::env::temp_dir().join(format!("gc_db_{}_{}.db", tag, std::process::id()));
        let _ = std::fs::remove_file(&path);
        (Database::open(&path).expect("建临时库"), path)
    }

    /// issue #81 + #98：`GALLERY_DATA_DIR` 是 e2e 的数据隔离口子，优先级最高。
    ///
    /// 覆盖目录即使建得出来、home 也给了，仍必须落在覆盖目录；且 home 目录
    /// 不能被顺手创建（证明覆盖分支根本没碰 home）。
    #[test]
    fn data_dir_override_wins_and_creates_directory() {
        let base = std::env::temp_dir().join(format!("gc_override_{}", std::process::id()));
        let dir = base.join("override");
        let home = base.join("home");
        let _ = std::fs::remove_dir_all(&base);
        let path = resolve_db_path(Some(dir.clone()), Some(home.clone()));
        assert_eq!(path, dir.join("gallery_culling.db"));
        assert!(
            dir.is_dir(),
            "覆盖目录应被创建，否则 Connection::open 建不了库"
        );
        assert!(!home.exists(), "覆盖优先时不能碰用户 home 目录");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// issue #98：默认落点固定在用户 home 的 `.galleryculling` 子目录，
    /// 既不是 cwd 相对库，也不是 temp —— 换安装目录 / cwd 不改写同一份配置。
    ///
    /// 变异墓碑：把实现里的 `home.join(APP_DATA_SUBDIR)` 改回
    /// `PathBuf::from(DB_FILE_NAME)`，这条必须红。
    #[test]
    fn default_db_path_lands_in_user_home() {
        let home = std::env::temp_dir().join(format!("gc_home_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let expected = home.join(".galleryculling").join("gallery_culling.db");
        let path = resolve_db_path(None, Some(home.clone()));
        assert_eq!(path, expected, "默认库必须落在用户 home 的固定子目录");
        assert_ne!(
            path,
            PathBuf::from("gallery_culling.db"),
            "不能再是 cwd 相对库"
        );
        assert_ne!(
            path,
            std::env::temp_dir().join("gallery_culling.db"),
            "不能再落 temp"
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 空串 / 未设置覆盖时按「未设置」处理，走默认 home 落点。
    /// （原用例锁的「cwd 可写用相对库 / 不可写落 temp」是 issue #98 要删掉的旧行为。）
    #[test]
    fn empty_or_missing_data_dir_uses_home() {
        let home = std::env::temp_dir().join(format!("gc_empty_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let expected = home.join(".galleryculling").join("gallery_culling.db");
        assert_eq!(
            resolve_db_path(Some(PathBuf::new()), Some(home.clone())),
            expected
        );
        assert_eq!(resolve_db_path(None, Some(home.clone())), expected);
        let _ = std::fs::remove_dir_all(&home);
    }

    /// 覆盖目录建不出来时不回落用户库：仍返回覆盖路径，让 Connection::open 报错。
    /// 用一个「文件挡住路径」的目录逼 create_dir_all 失败。
    #[test]
    fn override_dir_failure_does_not_fall_back_to_home() {
        let base = std::env::temp_dir().join(format!("gc_override_fail_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let blocker = base.join("blocker");
        std::fs::write(&blocker, b"not a dir").unwrap();
        let impossible = blocker.join("child"); // 父是文件，create_dir_all 必失败
        let home = base.join("home");
        let path = resolve_db_path(Some(impossible.clone()), Some(home.clone()));
        assert_eq!(
            path,
            impossible.join("gallery_culling.db"),
            "隔离失败仍返回覆盖路径"
        );
        assert!(
            !home.join(".galleryculling").exists(),
            "绝不回落写用户 home 库"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 连 home 都取不到时才落 temp（极端兜底，与 cwd 可写性无关）。
    #[test]
    fn no_home_falls_back_to_temp() {
        assert_eq!(
            resolve_db_path(None, None),
            std::env::temp_dir().join("gallery_culling.db")
        );
    }

    /// issue #98 一次性迁移：home 库不存在 + cwd 旧库存在 → 复制（保留源）。
    #[test]
    fn migrate_legacy_db_copies_keeps_source() {
        let base = std::env::temp_dir().join(format!("gc_migrate_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let legacy = base.join("legacy.db");
        let target = base.join("home").join("gallery_culling.db");
        std::fs::write(&legacy, b"old settings bytes").unwrap();

        migrate_legacy_db(&target, &legacy);
        assert_eq!(std::fs::read(&target).unwrap(), b"old settings bytes");
        assert_eq!(
            std::fs::read(&legacy).unwrap(),
            b"old settings bytes",
            "源必须保留（不移动）"
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 目标已存在时绝不覆盖（新配置不能被旧库回灌）。
    #[test]
    fn migrate_legacy_db_does_not_overwrite_existing_target() {
        let base = std::env::temp_dir().join(format!("gc_migrate_noover_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let legacy = base.join("legacy.db");
        let target = base.join("home").join("gallery_culling.db");
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        std::fs::write(&legacy, b"old").unwrap();
        std::fs::write(&target, b"new").unwrap();

        migrate_legacy_db(&target, &legacy);
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// 源不存在时是空操作（首次全新安装不该凭空造库）。
    #[test]
    fn migrate_legacy_db_no_source_is_noop() {
        let base = std::env::temp_dir().join(format!("gc_migrate_nosrc_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let legacy = base.join("missing.db");
        let target = base.join("home").join("gallery_culling.db");

        migrate_legacy_db(&target, &legacy);
        assert!(!target.exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// issue #103 PA：`get_db_path` 门控用例共享的串行锁（沿用
    /// `thumbnail.rs:630` 的 `ENV_LOCK` 范式）。测试并行跑，改 env 与 cwd 的
    /// 用例必须互斥。
    static GATE_ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// 改 env 与 cwd 的用例的还原守卫：`Drop` 时恢复三件套与 cwd（panic 也恢复）。
    struct EnvCwdGuard {
        data: Option<std::ffi::OsString>,
        profile: Option<std::ffi::OsString>,
        home: Option<std::ffi::OsString>,
        cwd: PathBuf,
    }

    impl Drop for EnvCwdGuard {
        fn drop(&mut self) {
            match &self.data {
                Some(v) => std::env::set_var(DATA_DIR_ENV, v),
                None => std::env::remove_var(DATA_DIR_ENV),
            }
            match &self.profile {
                Some(v) => std::env::set_var("USERPROFILE", v),
                None => std::env::remove_var("USERPROFILE"),
            }
            match &self.home {
                Some(v) => std::env::set_var("HOME", v),
                None => std::env::remove_var("HOME"),
            }
            let _ = std::env::set_current_dir(&self.cwd);
        }
    }

    fn capture_env_cwd() -> EnvCwdGuard {
        EnvCwdGuard {
            data: std::env::var_os(DATA_DIR_ENV),
            profile: std::env::var_os("USERPROFILE"),
            home: std::env::var_os("HOME"),
            cwd: std::env::current_dir().unwrap(),
        }
    }

    /// issue #103 PA 墓碑：设 `GALLERY_DATA_DIR` 时绝不迁移 —— 否则会把用户
    /// 真实库灌进 e2e 隔离目录（issue #81 数据隔离契约）。
    ///
    /// 用真 tmpdir + 真 env：`cwd` 里放一份「用户旧库」，`GALLERY_DATA_DIR` 指向
    /// 隔离目录，调 `get_db_path()` 后隔离目录里绝不能出现库文件，旧库字节不变，
    /// 且 home 不被碰。
    ///
    /// 变异墓碑：把 `get_db_path` 的门控 `data_dir.is_none()` 改宽（恒迁移），
    /// 这条必须红。
    #[test]
    fn get_db_path_override_never_migrates_legacy_db() {
        let _lock = GATE_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let base = std::env::temp_dir().join(format!("gc_gate_override_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let cwd = base.join("cwd");
        let override_dir = base.join("override");
        let home = base.join("home");
        std::fs::create_dir_all(&cwd).unwrap();
        let legacy = cwd.join("gallery_culling.db");
        std::fs::write(&legacy, b"user-real-db-bytes").unwrap();

        let _guard = capture_env_cwd();
        std::env::set_var(DATA_DIR_ENV, &override_dir);
        std::env::set_var("USERPROFILE", &home);
        std::env::set_var("HOME", &home);
        std::env::set_current_dir(&cwd).unwrap();

        let path = get_db_path();
        assert_eq!(path, override_dir.join("gallery_culling.db"));
        assert!(
            !override_dir.join("gallery_culling.db").exists(),
            "设 GALLERY_DATA_DIR 时绝不迁移旧库到覆盖目录，否则会把用户真实库灌进e2e隔离目录"
        );
        assert_eq!(
            std::fs::read(&legacy).unwrap(),
            b"user-real-db-bytes",
            "源必须保留（不移动）"
        );
        assert!(!home.exists(), "覆盖优先时不能碰用户 home 目录");

        drop(_guard);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// issue #103 PA 墓碑：默认分支（未设覆盖、home 可用）跑一次性迁移，且绝不
    /// 在 cwd 产生 0 字节 `gallery_culling.db`（issue #81 的教训）。
    ///
    /// 两段同锁内：先空 `cwd` 调 `get_db_path()` 断言 `cwd` 无文件；再写入旧库后
    /// 再次调用，断言 home 库被复制、源保留。变异（门控改窄为永不迁移，或把旧的
    /// `OpenOptions::create` 可写性探测加回来）必须让这条红。
    #[test]
    fn get_db_path_default_migrates_once_and_never_touches_cwd() {
        let _lock = GATE_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let base = std::env::temp_dir().join(format!("gc_gate_default_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let cwd = base.join("cwd");
        let home = base.join("home");
        std::fs::create_dir_all(&cwd).unwrap();
        let legacy = cwd.join("gallery_culling.db");

        let _guard = capture_env_cwd();
        std::env::remove_var(DATA_DIR_ENV);
        std::env::set_var("USERPROFILE", &home);
        std::env::set_var("HOME", &home);
        std::env::set_current_dir(&cwd).unwrap();

        // 空 cwd：默认分支绝不能在 cwd 产生 0 字节库（旧 `OpenOptions` 探测的教训）。
        let path = get_db_path();
        assert_eq!(path, home.join(".galleryculling").join("gallery_culling.db"));
        assert!(
            !legacy.exists(),
            "默认分支绝不能在 cwd 产生 0 字节 gallery_culling.db"
        );
        assert!(
            !home
                .join(".galleryculling")
                .join("gallery_culling.db")
                .exists(),
            "无旧库时首次启动不凭空造库文件"
        );

        // 写入旧库后再次调用：默认分支必须一次性迁移到 home，源保留。
        std::fs::write(&legacy, b"legacy-settings").unwrap();
        let path2 = get_db_path();
        assert_eq!(path2, home.join(".galleryculling").join("gallery_culling.db"));
        assert_eq!(
            std::fs::read(home.join(".galleryculling").join("gallery_culling.db")).unwrap(),
            b"legacy-settings",
            "默认分支必须把 cwd 旧库复制到 home"
        );
        assert_eq!(
            std::fs::read(&legacy).unwrap(),
            b"legacy-settings",
            "迁移只复制不移动，cwd 源必须保留"
        );

        drop(_guard);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn pending_upsert_keeps_latest_intent() {
        let (db, path) = temp_db("pending_upsert");
        db.enqueue_pending("C:/p/a.JPG", 3, "none", "Red", 100, None)
            .unwrap();
        // 同一张照片再改一次：只保留最新一条，不能堆成两行。
        // 色标也必须跟着覆盖 —— 否则回放会把红标写回一张已经改过标的照片。
        db.enqueue_pending("C:/p/a.JPG", 5, "pick", "Blue", 200, None)
            .unwrap();

        let rows = db.list_pending().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0],
            PendingWrite {
                photo_path: "C:/p/a.JPG".to_string(),
                rating: 5,
                flag: "pick".to_string(),
                label: "Blue".to_string(),
                jpg_path: None,
                updated_at: 200,
            }
        );

        let _ = std::fs::remove_file(&path);
    }

    /// 升级路径：色标之前创建的 `pending_xmp` 没有 label 列。
    /// `CREATE TABLE IF NOT EXISTS` 不会补列，必须靠 `ensure_column`。
    #[test]
    fn old_pending_table_gets_label_column() {
        let path = std::env::temp_dir().join(format!("gc_db_migrate_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            // 造一个"旧版本"的库：表结构与色标落地前一致
            let conn = Connection::open(&path).expect("建旧库");
            conn.execute(
                "CREATE TABLE pending_xmp (
                    photo_path TEXT PRIMARY KEY,
                    rating     INTEGER NOT NULL,
                    flag       TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                )",
                [],
            )
            .expect("旧表");
            conn.execute(
                "INSERT INTO pending_xmp VALUES ('C:/p/old.JPG', 4, 'pick', 7)",
                [],
            )
            .expect("旧行");
        }

        let db = Database::open(&path).expect("打开旧库应自动补列");
        let rows = db.list_pending().expect("旧行仍可读");
        assert_eq!(rows.len(), 1, "补列不得丢行");
        assert_eq!(rows[0].label, "", "旧行的色标按空处理");
        // 补列之后能正常写新值
        db.enqueue_pending("C:/p/new.JPG", 1, "none", "Green", 8, None)
            .expect("写新行");
        assert_eq!(db.count_pending().unwrap(), 2);

        drop(db);
        let _ = std::fs::remove_file(&path);
    }

    /// issue #206：老库的 `pending_xmp` 没有 `jpg_path` 列，打开时必须自动补上。
    /// 缺列时 `list_pending`/`lookup_pending` 的 SELECT 会直接报错，升级用户读不到
    /// 待写盘意图；补列后旧行按 `None` 处理，新行可写 `Some` 并往返读回。
    #[test]
    fn old_pending_table_gets_jpg_path_column() {
        let path =
            std::env::temp_dir().join(format!("gc_db_migrate_jpg_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            let conn = Connection::open(&path).expect("建旧库");
            conn.execute(
                "CREATE TABLE pending_xmp (
                    photo_path TEXT PRIMARY KEY,
                    rating     INTEGER NOT NULL,
                    flag       TEXT NOT NULL,
                    label      TEXT NOT NULL DEFAULT '',
                    updated_at INTEGER NOT NULL
                )",
                [],
            )
            .expect("旧表");
            conn.execute(
                "INSERT INTO pending_xmp VALUES ('C:/p/old.ARW', 4, 'pick', '', 7)",
                [],
            )
            .expect("旧行");
        }

        let db = Database::open(&path).expect("打开旧库应自动补列");
        let rows = db.list_pending().expect("旧行仍可读");
        assert_eq!(rows.len(), 1, "补列不得丢行");
        assert_eq!(rows[0].jpg_path, None, "旧行的配对 JPG 按 None 处理");

        // 补列之后能写 Some 并往返读回（回放带 jpg_path 的链路）。
        db.enqueue_pending("C:/p/new.ARW", 1, "none", "", 8, Some("C:/p/new.jpg"))
            .expect("写新行");
        let rows = db.list_pending().expect("重读");
        let new_row = rows
            .iter()
            .find(|r| r.photo_path == "C:/p/new.ARW")
            .expect("新行");
        assert_eq!(new_row.jpg_path.as_deref(), Some("C:/p/new.jpg"));

        drop(db);
        let _ = std::fs::remove_file(&path);
    }

    /// issue #200：老库的 `xmp_cursor` 没有 `retouched` 列，打开时必须自动补上。
    ///
    /// 这条是给**升级用户**兜底的：`lookup_xmp_cursor` 的 SELECT 里带了这一列，
    /// 少了 `ensure_column` 老库会直接报错（读游标失败 → 每次刷新整盘报 failed），
    /// 而不是「标记不亮」这种温和症状。造一张旧表结构再打开，就是为了让缺列
    /// 那个版本的代码在这里红。
    #[test]
    fn old_xmp_cursor_table_gets_retouched_column() {
        let path = std::env::temp_dir().join(format!("gc_db_cursor_{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        {
            // 造一个「已精修」落地前的库：表结构与那个版本一致（无 retouched）
            let conn = Connection::open(&path).expect("建旧库");
            conn.execute(
                "CREATE TABLE xmp_cursor (
                    sidecar_path TEXT PRIMARY KEY,
                    mtime_ms     INTEGER NOT NULL,
                    rating       INTEGER NOT NULL,
                    flag         TEXT NOT NULL,
                    label        TEXT NOT NULL DEFAULT '',
                    seen_at      INTEGER NOT NULL
                )",
                [],
            )
            .expect("旧表");
            conn.execute(
                "INSERT INTO xmp_cursor VALUES ('C:/p/old.xmp', 1000, 4, 'pick', 'Red', 500)",
                [],
            )
            .expect("旧行");
        }

        let db = Database::open(&path).expect("打开旧库应自动补列");
        let row = db
            .lookup_xmp_cursor("C:/p/old.xmp")
            .expect("补列后旧行仍可读")
            .expect("旧行不该丢");
        assert_eq!(row.rating, 4, "补列不得丢行");
        assert_eq!(row.label, "Red");
        assert!(!row.retouched, "旧行的已精修按 false 处理");

        // 补列之后能正常写/读新值
        db.upsert_xmp_cursor(&XmpCursor {
            sidecar_path: "C:/p/old.xmp".to_string(),
            mtime_ms: 2000,
            rating: 4,
            flag: "pick".to_string(),
            label: "Red".to_string(),
            retouched: true,
        })
        .expect("写新值");
        assert!(
            db.lookup_xmp_cursor("C:/p/old.xmp")
                .unwrap()
                .unwrap()
                .retouched,
            "补列后写入的 true 必须读得回来"
        );

        drop(db);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn pending_roundtrip_and_delete() {
        let (db, path) = temp_db("pending_roundtrip");
        db.enqueue_pending("C:/p/a.JPG", 1, "reject", "", 10, None).unwrap();
        db.enqueue_pending("C:/p/b.JPG", 4, "pick", "", 20, None).unwrap();
        assert_eq!(db.count_pending().unwrap(), 2);

        db.delete_pending("C:/p/a.JPG").unwrap();
        let rows = db.list_pending().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].photo_path, "C:/p/b.JPG");

        // 删不存在的行不算错（回放可能重复删）
        db.delete_pending("C:/p/missing.JPG").unwrap();

        let _ = std::fs::remove_file(&path);
    }

    /// 意图必须活过进程重启：这是 FR-03「零丢失」的全部依据。
    #[test]
    fn pending_survives_reopen() {
        let (db, path) = temp_db("pending_reopen");
        db.enqueue_pending("C:/p/a.JPG", 2, "pick", "", 42, None)
            .unwrap();
        drop(db);

        let reopened = Database::open(&path).expect("重开");
        let rows = reopened.list_pending().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].rating, 2);
        assert_eq!(rows[0].updated_at, 42);

        let _ = std::fs::remove_file(&path);
    }

    /// issue #108 PK：会话键归一化——不同写法同 key（斜杠/大小写/末尾斜杠）。
    /// 变异墓碑：去掉 `normalize_session_key`（恢复精确字符串匹配），本条必须红。
    #[test]
    fn session_key_normalization_roundtrip() {
        assert_eq!(normalize_session_key("D:\\shoot\\JPG"), "d:/shoot/jpg");
        assert_eq!(normalize_session_key("D:/shoot/JPG/"), "d:/shoot/jpg");
        assert_eq!(normalize_session_key("d:/shoot/jpg"), "d:/shoot/jpg");
        assert_eq!(
            normalize_session_key("  D:/Shoot/JPG\\\\  "),
            "d:/shoot/jpg"
        );

        let (db, path) = temp_db("session_norm");
        db.save_session("D:\\shoot\\JPG", "", 46, "time_filename")
            .unwrap();
        // 另一种写法读回同一行
        let hit = db.load_session("d:/shoot/jpg/").unwrap();
        assert_eq!(hit, Some((46, "time_filename".to_string())));

        // 第二种写法覆盖同一行（不产生第二行）
        db.save_session("d:/shoot/jpg/", "", 7, "filename").unwrap();
        let hit2 = db.load_session("D:\\shoot\\JPG").unwrap();
        assert_eq!(hit2, Some((7, "filename".to_string())));

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn settings_pairs_contains_lumen_keys() {
        let s = AppSettings::default();
        let pairs = settings_pairs(&s);
        let map: std::collections::HashMap<&str, String> = pairs.into_iter().collect();
        // issue #68：sidecar 随包分发，新装默认开启
        assert_eq!(map.get("lumen_enabled").map(String::as_str), Some("true"));
        assert_eq!(map.get("lumen_cli_path").map(String::as_str), Some(""));
        // issue #192：宫格缩略图恒走相机内嵌图，`lumen_grid_thumbnails` 键已下线。
        // 老库里残留的同名行读时被 apply_setting 的 `_ => {}` 忽略、也不再回写。
        assert!(
            !map.contains_key("lumen_grid_thumbnails"),
            "该键已下线，不得再落盘"
        );
        // issue #67：调色自动保存默认开启，且必须与其它键一起落盘
        assert_eq!(map.get("tone_auto_save").map(String::as_str), Some("true"));
        assert_eq!(
            map.get("shortcut_preset").map(String::as_str),
            Some("left_hand")
        );
        // 既有 5 键不回归
        assert!(map.contains_key("photoshop_path"));
        assert!(map.contains_key("thumbnail_width"));
        assert_eq!(
            map.get("include_subfolders").map(String::as_str),
            Some("false")
        );
        assert_eq!(map.get("recent_folders").map(String::as_str), Some("[]"));
        assert_eq!(map.get("sort_direction").map(String::as_str), Some("asc"));
        assert_eq!(map.get("external_editors").map(String::as_str), Some("[]"));
        assert!(map.contains_key("xmp_interop"));
        assert_eq!(map.len(), 15);
    }

    #[test]
    fn apply_setting_lumen_roundtrip() {
        let mut s = AppSettings::default();
        assert!(s.lumen_enabled, "默认必须开启（随包 sidecar）");
        apply_setting(&mut s, "lumen_enabled", "true");
        assert!(s.lumen_enabled);
        apply_setting(&mut s, "lumen_enabled", "false");
        assert!(!s.lumen_enabled);
        apply_setting(&mut s, "lumen_cli_path", r"C:\lumen\lumen-cli.exe");
        assert_eq!(s.lumen_cli_path, r"C:\lumen\lumen-cli.exe");
    }

    #[test]
    fn apply_setting_existing_keys_unchanged() {
        let mut s = AppSettings::default();
        apply_setting(&mut s, "photoshop_path", r"C:\ps\PS.exe");
        apply_setting(&mut s, "thumbnail_width", "300");
        apply_setting(&mut s, "sort_order", "rating");
        assert_eq!(s.photoshop_path, r"C:\ps\PS.exe");
        assert_eq!(s.thumbnail_width, 300);
        assert_eq!(s.sort_order, "rating");
    }

    #[test]
    fn apply_setting_junk_values_tolerated() {
        let mut s = AppSettings::default();
        // 沿用既有解析口径：只有字面量 "true" 才是开启，垃圾值一律按关闭处理
        apply_setting(&mut s, "lumen_enabled", "yes");
        assert!(!s.lumen_enabled);
        apply_setting(&mut s, "thumbnail_width", "not-a-number");
        assert_eq!(s.thumbnail_width, 200); // 默认值不被污染
        apply_setting(&mut s, "unknown_future_key", "x"); // 未知键静默忽略
    }

    /// issue #67：调色自动保存的默认值与「显式关闭」口径。
    ///
    /// - 缺键 → 默认开启（全新安装与老库都走这条）；
    /// - 显式 `"false"` → 保持关闭，不因为「默认改成开」被翻回来；
    /// - 垃圾值 → 保持当前值，不能把默认开启误读成关闭。
    #[test]
    fn tone_auto_save_defaults_on_and_keeps_explicit_off() {
        let mut s = AppSettings::default();
        assert!(s.tone_auto_save, "全新安装必须默认开启");
        assert_eq!(
            settings_pairs(&s)
                .into_iter()
                .find(|(k, _)| *k == "tone_auto_save")
                .map(|(_, v)| v)
                .as_deref(),
            Some("true")
        );

        apply_setting(&mut s, "tone_auto_save", "false");
        assert!(!s.tone_auto_save);
        apply_setting(&mut s, "tone_auto_save", "not-a-bool");
        assert!(!s.tone_auto_save, "垃圾值不能把显式关闭翻回开启");
    }

    /// issue #67：显式关闭必须跨「保存 → 重新读取」存活（重启后仍关）。
    #[test]
    fn tone_auto_save_explicit_off_survives_reload() {
        let (db, path) = temp_db("tone_auto_save_reload");
        let mut s = AppSettings::default();
        s.tone_auto_save = false;
        db.save_settings(&s).unwrap();
        let loaded = db.load_settings().unwrap();
        assert!(!loaded.tone_auto_save);
        let _ = std::fs::remove_file(&path);
    }

    /// issue #67：老库完全没有这个键时，读回必须是默认开启。
    #[test]
    fn tone_auto_save_missing_key_loads_as_enabled() {
        let (db, path) = temp_db("tone_auto_save_missing");
        let loaded = db.load_settings().unwrap();
        assert!(loaded.tone_auto_save);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn shortcut_preset_roundtrip_and_invalid_value_guard() {
        let (db, path) = temp_db("shortcut_preset_reload");
        // 老库缺键时回落 left_hand
        let initial = db.load_settings().unwrap();
        assert_eq!(initial.shortcut_preset, "left_hand");

        // 切到 lightroom_classic 并跨重载保留
        let mut s = AppSettings::default();
        s.shortcut_preset = "lightroom_classic".to_string();
        db.save_settings(&s).unwrap();
        let loaded = db.load_settings().unwrap();
        assert_eq!(loaded.shortcut_preset, "lightroom_classic");

        // 非法值不得污染当前预设
        let mut guarded = loaded;
        apply_setting(&mut guarded, "shortcut_preset", "invalid_preset");
        assert_eq!(guarded.shortcut_preset, "lightroom_classic");

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn include_subfolders_defaults_off_and_persists_on() {
        let mut s = AppSettings::default();
        assert!(!s.include_subfolders, "默认必须关闭，保持平铺扫描向后兼容");

        apply_setting(&mut s, "include_subfolders", "true");
        assert!(s.include_subfolders);
        apply_setting(&mut s, "include_subfolders", "not-a-bool");
        assert!(s.include_subfolders, "垃圾值不能覆盖已保存的布尔状态");
        apply_setting(&mut s, "include_subfolders", "false");
        assert!(!s.include_subfolders);

        let (db, path) = temp_db("include_subfolders_reload");
        assert!(!db.load_settings().unwrap().include_subfolders);
        s.include_subfolders = true;
        db.save_settings(&s).unwrap();
        assert!(db.load_settings().unwrap().include_subfolders);
        let _ = std::fs::remove_file(&path);
    }

    fn cursor(path: &str, mtime: i64, rating: u8, flag: &str, label: &str) -> XmpCursor {
        XmpCursor {
            sidecar_path: path.to_string(),
            mtime_ms: mtime,
            rating,
            flag: flag.to_string(),
            label: label.to_string(),
            retouched: false,
        }
    }

    /// 游标必须能被读回，且「同一侧边栏再写一次」只更新不新增。
    #[test]
    fn xmp_cursor_roundtrip_and_upsert() {
        let (db, path) = temp_db("cursor_roundtrip");
        db.upsert_xmp_cursor(&cursor("C:/p/a.xmp", 1000, 3, "pick", "Red"))
            .unwrap();

        let got = db
            .lookup_xmp_cursor("C:/p/a.xmp")
            .unwrap()
            .expect("应能读回");
        assert_eq!(got, cursor("C:/p/a.xmp", 1000, 3, "pick", "Red"));

        // 外部又改了一次：同一路径覆盖，不新增行
        db.upsert_xmp_cursor(&cursor("C:/p/a.xmp", 2000, 5, "none", ""))
            .unwrap();
        let got = db.lookup_xmp_cursor("C:/p/a.xmp").unwrap().unwrap();
        assert_eq!(got.mtime_ms, 2000, "mtime 必须跟着更新");
        assert_eq!(got.rating, 5);
        assert_eq!(got.flag, "none");

        // 没记录过 = None（不是空游标，调用方要能区分「从未读过」与「读过但空」）
        assert!(db.lookup_xmp_cursor("C:/p/missing.xmp").unwrap().is_none());

        let _ = std::fs::remove_file(&path);
    }

    /// 侧边栏消失后游标要能删掉，否则每次刷新都重判一次「外部删除」。
    #[test]
    fn xmp_cursor_delete() {
        let (db, path) = temp_db("cursor_delete");
        db.upsert_xmp_cursor(&cursor("C:/p/a.xmp", 1, 2, "none", ""))
            .unwrap();
        db.delete_xmp_cursor("C:/p/a.xmp").unwrap();
        assert!(db.lookup_xmp_cursor("C:/p/a.xmp").unwrap().is_none());
        // 删不存在的行不算错
        db.delete_xmp_cursor("C:/p/none.xmp").unwrap();
        let _ = std::fs::remove_file(&path);
    }

    /// 批量写（扫描收尾）：一次写多条，空批次是空操作。
    #[test]
    fn xmp_cursor_batch_upsert() {
        let (db, path) = temp_db("cursor_batch");
        db.upsert_xmp_cursors(&[]).expect("空批次应直接返回");

        db.upsert_xmp_cursors(&[
            cursor("C:/p/a.xmp", 10, 1, "none", ""),
            cursor("C:/p/b.xmp", 20, 2, "pick", "Blue"),
        ])
        .unwrap();

        assert_eq!(db.lookup_xmp_cursor("C:/p/a.xmp").unwrap().unwrap().rating, 1);
        let b = db.lookup_xmp_cursor("C:/p/b.xmp").unwrap().unwrap();
        assert_eq!(b.rating, 2);
        assert_eq!(b.label, "Blue");

        // 覆盖已有行而不是报主键冲突
        db.upsert_xmp_cursors(&[cursor("C:/p/a.xmp", 11, 4, "reject", "")])
            .unwrap();
        let a = db.lookup_xmp_cursor("C:/p/a.xmp").unwrap().unwrap();
        assert_eq!(a.mtime_ms, 11);
        assert_eq!(a.rating, 4);
        assert_eq!(a.flag, "reject");

        let _ = std::fs::remove_file(&path);
    }

    /// 批量查游标必须跨 500 条分片边界（> 1,000 条）完整返回，不撞 SQLite 变量上限。
    #[test]
    fn lookup_xmp_cursors_chunks_over_1000_paths() {
        let (db, path) = temp_db("cursor_lookup_chunks");

        assert!(
            db.lookup_xmp_cursors::<&str>(&[]).unwrap().is_empty(),
            "空切片直接返回空 map"
        );

        let total = 1_250usize;
        let seed: Vec<XmpCursor> = (0..total)
            .map(|i| XmpCursor {
                sidecar_path: format!("C:/p/chunk_{:04}.xmp", i),
                mtime_ms: 1000 + i as i64,
                rating: (i % 6) as u8,
                flag: if i % 3 == 0 { "pick" } else { "none" }.to_string(),
                label: if i % 2 == 0 { "Blue" } else { "" }.to_string(),
                retouched: i % 5 == 0,
            })
            .collect();
        db.upsert_xmp_cursors(&seed).unwrap();

        let mut query_paths: Vec<String> = seed.iter().map(|c| c.sidecar_path.clone()).collect();
        for i in 0..100 {
            query_paths.push(format!("C:/p/missing_{:04}.xmp", i));
        }

        let got = db.lookup_xmp_cursors(&query_paths).unwrap();
        assert_eq!(got.len(), total, "应恰好命中全部 1,250 条已存在游标");
        for expected in &seed {
            assert_eq!(got.get(&expected.sidecar_path), Some(expected));
        }
        assert!(!got.contains_key("C:/p/missing_0000.xmp"));

        let _ = std::fs::remove_file(&path);
    }

    /// 刷新批次提交：单事务同时完成 pending 删除、游标 upsert 与游标删除；任一步失败全量回滚。
    #[test]
    fn apply_xmp_refresh_batch_commits_and_rolls_back_atomically() {
        let (db, path) = temp_db("refresh_batch_atomic");

        // 空批次是空操作
        db.apply_xmp_refresh_batch(&[], &[], &[])
            .expect("空批次应直接返回");

        db.enqueue_pending("C:/p/synced.ARW", 4, "pick", "Red", 100, None)
            .unwrap();
        db.enqueue_pending("C:/p/keep.ARW", 2, "none", "", 101, None)
            .unwrap();
        db.upsert_xmp_cursors(&[
            cursor("C:/p/update.xmp", 1000, 2, "none", ""),
            cursor("C:/p/remove.xmp", 1000, 3, "pick", ""),
        ])
        .unwrap();

        let mut updated = cursor("C:/p/update.xmp", 2000, 5, "pick", "Blue");
        updated.retouched = true;
        let inserted = cursor("C:/p/new.xmp", 3000, 1, "none", "");

        let pw_synced = db.lookup_pending("C:/p/synced.ARW").unwrap().unwrap();
        db.apply_xmp_refresh_batch(
            std::slice::from_ref(&pw_synced),
            &[updated.clone(), inserted.clone()],
            &["C:/p/remove.xmp".to_string()],
        )
        .expect("混合批次应提交成功");

        assert!(db.lookup_pending("C:/p/synced.ARW").unwrap().is_none());
        assert!(db.lookup_pending("C:/p/keep.ARW").unwrap().is_some());
        assert_eq!(
            db.lookup_xmp_cursor("C:/p/update.xmp").unwrap(),
            Some(updated)
        );
        assert_eq!(
            db.lookup_xmp_cursor("C:/p/new.xmp").unwrap(),
            Some(inserted)
        );
        assert!(db.lookup_xmp_cursor("C:/p/remove.xmp").unwrap().is_none());

        // 原子性验证：触发器在最后一步 delete_xmp_cursor 报错时，前面的 pending 删除与 cursor 写入必须全部回滚
        db.upsert_xmp_cursor(&cursor("C:/p/fail_del.xmp", 500, 3, "none", ""))
            .unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch(
                "CREATE TRIGGER fail_cursor_delete BEFORE DELETE ON xmp_cursor
                 BEGIN
                     SELECT RAISE(ABORT, 'simulated delete failure');
                 END;",
            )
            .unwrap();
        }

        let pw_keep = db.lookup_pending("C:/p/keep.ARW").unwrap().unwrap();
        let err = db.apply_xmp_refresh_batch(
            std::slice::from_ref(&pw_keep),
            &[cursor("C:/p/rolled_back.xmp", 999, 5, "none", "")],
            &["C:/p/fail_del.xmp".to_string()],
        );
        assert!(err.is_err(), "触发器应导致批次失败");
        assert!(
            db.lookup_pending("C:/p/keep.ARW").unwrap().is_some(),
            "事务回滚后 pending 删除必须撤销"
        );
        assert!(
            db.lookup_xmp_cursor("C:/p/rolled_back.xmp")
                .unwrap()
                .is_none(),
            "事务回滚后新游标写入必须撤销"
        );
        assert!(
            db.lookup_xmp_cursor("C:/p/fail_del.xmp").unwrap().is_some(),
            "被中止的游标删除必须保留原行"
        );

        let _ = std::fs::remove_file(&path);
    }

    /// 竞态保护：批次提交时只删与快照完全一致的 pending 行；刷新中途用户新打的评级不得被误删。
    #[test]
    fn apply_xmp_refresh_batch_compare_and_delete_keeps_newer_intent() {
        let (db, path) = temp_db("refresh_batch_compare_delete");
        db.enqueue_pending("C:/p/race.ARW", 3, "none", "", 100, None)
            .unwrap();
        let old_snapshot = db.lookup_pending("C:/p/race.ARW").unwrap().unwrap();

        // 模拟刷新主循环读完快照后、批次事务提交前，用户把星级改成了 5。
        db.enqueue_pending("C:/p/race.ARW", 5, "pick", "Red", 200, None)
            .unwrap();

        db.apply_xmp_refresh_batch(std::slice::from_ref(&old_snapshot), &[], &[])
            .unwrap();
        let after = db.lookup_pending("C:/p/race.ARW").unwrap();
        assert!(after.is_some(), "新评级意图不能被旧快照的条件删除误删");
        assert_eq!(after.as_ref().unwrap().rating, 5);

        // 用最新快照删除则能正常删掉已同步意图。
        let latest = after.unwrap();
        db.apply_xmp_refresh_batch(std::slice::from_ref(&latest), &[], &[])
            .unwrap();
        assert!(db.lookup_pending("C:/p/race.ARW").unwrap().is_none());

        let _ = std::fs::remove_file(&path);
    }

    /// 单张查 pending：刷新时问 10k 次，不能每次全表扫。
    #[test]
    fn lookup_pending_returns_only_that_row() {
        let (db, path) = temp_db("pending_lookup");
        db.enqueue_pending("C:/p/a.JPG", 3, "pick", "Red", 100, None)
            .unwrap();
        db.enqueue_pending("C:/p/b.JPG", 5, "none", "", 200, None)
            .unwrap();

        let a = db.lookup_pending("C:/p/a.JPG").unwrap().expect("应有记录");
        assert_eq!(a.rating, 3);
        assert_eq!(a.flag, "pick");
        assert_eq!(a.label, "Red");
        assert_eq!(a.updated_at, 100);

        assert!(db.lookup_pending("C:/p/c.JPG").unwrap().is_none());

        let _ = std::fs::remove_file(&path);
    }

    /* ---------------- 镜头快捷预设（ADR-013） ---------------- */

    fn preset(name: &str, focal: &str, aperture: &str) -> LensPreset {
        LensPreset {
            name: name.to_string(),
            focal: focal.to_string(),
            aperture: aperture.to_string(),
        }
    }

    /// 直接读库里的原始值（绕过 load），用来断言「读路径不改写用户数据」。
    fn raw_presets_value(db: &Database) -> Option<String> {
        let conn = db.conn.lock().unwrap();
        conn.query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![LENS_PRESETS_KEY],
            |row| row.get::<_, String>(0),
        )
        .ok()
    }

    /// 老库升级：从来没有 `lens_presets` 键 → 出厂 6 条。
    #[test]
    fn lens_presets_default_when_key_absent() {
        let (db, path) = temp_db("lens_default");

        let got = db.load_lens_presets().unwrap();
        assert_eq!(got.len(), 6, "出厂预设应为 6 条");
        assert_eq!(got[0].name, "Voigtlander APO-LANTHAR 50mm F2");
        assert_eq!(got[0].focal, "50mm");
        assert_eq!(got[0].aperture, "f/2.0");
        // 读不能产生副作用：库里依然没有这个键。
        assert!(raw_presets_value(&db).is_none());

        let _ = std::fs::remove_file(&path);
    }

    /// 存进去什么读回来什么：顺序、大小写、空格、中文都要原样。
    #[test]
    fn lens_presets_roundtrip_keeps_order() {
        let (db, path) = temp_db("lens_roundtrip");
        let mine = vec![
            preset("Voigtlander VM 21mm F3.5", "21mm", "f/3.5"),
            preset("Zeiss ZM 35mm F2", "35mm", "f/2.0"),
            preset("七工匠 50mm F1.1", "50mm", "f/1.1"),
        ];

        db.save_lens_presets(&mine).unwrap();
        assert_eq!(db.load_lens_presets().unwrap(), mine);

        // 再存一次覆盖，不追加
        db.save_lens_presets(&mine[..1]).unwrap();
        assert_eq!(db.load_lens_presets().unwrap(), mine[..1].to_vec());

        let _ = std::fs::remove_file(&path);
    }

    /// 用户把列表删空 → 读回空。**绝不能**再补回出厂 6 条。
    ///
    /// 这是「缺键」与「空数组」必须分开处理的唯一理由，也是最容易写错的一处。
    #[test]
    fn lens_presets_empty_list_is_not_reseeded() {
        let (db, path) = temp_db("lens_empty");

        db.save_lens_presets(&[]).unwrap();
        assert_eq!(
            db.load_lens_presets().unwrap(),
            Vec::<LensPreset>::new(),
            "删空后必须保持为空，不能复种默认值"
        );
        assert_eq!(raw_presets_value(&db).as_deref(), Some("[]"));

        let _ = std::fs::remove_file(&path);
    }

    /// 库里的 JSON 坏了 → 退回出厂 6 条，且**不覆盖**坏值（读路径只读）。
    #[test]
    fn lens_presets_corrupt_json_falls_back_without_rewriting() {
        let (db, path) = temp_db("lens_corrupt");
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                params![LENS_PRESETS_KEY, "{not json"],
            )
            .unwrap();
        }

        let got = db.load_lens_presets().unwrap();
        assert_eq!(got.len(), 6);
        assert_eq!(
            raw_presets_value(&db).as_deref(),
            Some("{not json"),
            "读失败不能顺手把用户的原始数据抹掉"
        );

        // 下次保存才覆盖坏值
        db.save_lens_presets(&[preset("X 50mm F2", "50mm", "f/2.0")])
            .unwrap();
        assert_eq!(db.load_lens_presets().unwrap().len(), 1);

        let _ = std::fs::remove_file(&path);
    }

    /// 后端不信任前端：保存时 trim，没有名字的项直接丢掉。
    #[test]
    fn lens_presets_saved_sanitized() {
        let (db, path) = temp_db("lens_sanitize");
        let dirty = vec![
            preset("  VM 21mm F3.5  ", " 21mm ", " f/3.5 "),
            preset("   ", "50mm", "f/1.4"),
            preset("", "35mm", "f/2.0"),
        ];

        db.save_lens_presets(&dirty).unwrap();
        assert_eq!(
            db.load_lens_presets().unwrap(),
            vec![preset("VM 21mm F3.5", "21mm", "f/3.5")]
        );

        let _ = std::fs::remove_file(&path);
    }

    /// 设置弹窗保存（整体写回 10 个键）不能把预设冲掉。
    ///
    /// 这条锁住 ADR-013 的选型：预设用**独立键**，两条写路径互不干扰。
    #[test]
    fn save_settings_does_not_clobber_lens_presets() {
        let (db, path) = temp_db("lens_no_clobber");
        let mine = vec![preset("VM 21mm F3.5", "21mm", "f/3.5")];
        db.save_lens_presets(&mine).unwrap();

        db.save_settings(&AppSettings::default()).unwrap();

        assert_eq!(db.load_lens_presets().unwrap(), mine);
        let _ = std::fs::remove_file(&path);
    }

    /// issue #139：哨兵锁定 —— 文件不存在时 `file_mtime_secs` 必须返回 -1，
    /// 不是 0。-1 是 syncqueue 回放 `> updated_at`（syncqueue.rs:249）与
    /// lumen 同步 `> 0` 判据的区分器：「取不到」与真实 epoch 0 不可混同。
    /// 把 -1 改成 0（变异）本用例必红。
    #[test]
    fn file_mtime_missing_sentinel_is_minus_one() {
        let missing =
            std::env::temp_dir().join(format!("gc_db_missing_{}_139.xmp", std::process::id()));
        let _ = std::fs::remove_file(&missing);
        assert_eq!(
            file_mtime_secs(&missing),
            -1,
            "文件不存在时哨兵必须为 -1，不得退化为 0"
        );
        assert!(
            file_mtime_secs(&missing) <= 0,
            "哨兵必须非正：回放 `> updated_at` 不得误判为外部修改"
        );
    }

    /// issue #139：毫秒哨兵是 None（FR-08 增量游标靠它区分「无文件」与 epoch 0）。
    #[test]
    fn file_mtime_ms_missing_sentinel_is_none() {
        let missing =
            std::env::temp_dir().join(format!("gc_db_missing_ms_{}_139.xmp", std::process::id()));
        let _ = std::fs::remove_file(&missing);
        assert_eq!(
            file_mtime_ms(&missing),
            None,
            "文件不存在时毫秒哨兵必须为 None，不得退化为 0 秒"
        );
    }

    /// issue #139：当前时间在 epoch 之后，`now_secs()` 必须为正。
    #[test]
    fn now_secs_is_positive() {
        assert!(now_secs() > 0, "now_secs 应为当前 Unix 秒，必须 > 0");
    }

    #[test]
    fn recent_folders_roundtrip_and_legacy_default() {
        let (db, path) = temp_db("recent_folders_roundtrip");

        // 老库没有 recent_folders 键时，默认返回空数组。
        let legacy = db.load_settings().unwrap();
        assert!(legacy.recent_folders.is_empty());

        let entries = vec![
            RecentFolderEntry {
                jpg_folder: r"D:\Photos\2026-12-20_京都街拍".to_string(),
                raw_folder: r"D:\Photos\2026-12-20_京都街拍".to_string(),
                label: "2026-12-20_京都街拍".to_string(),
                last_opened_at: 1_700_000_200,
            },
            RecentFolderEntry {
                jpg_folder: r"E:\Shoots\2026-12-14_人像棚拍\JPG".to_string(),
                raw_folder: r"E:\Shoots\2026-12-14_人像棚拍\RAW".to_string(),
                label: "JPG".to_string(),
                last_opened_at: 1_700_000_100,
            },
        ];

        let mut settings = AppSettings::default();
        settings.recent_folders = entries.clone();
        db.save_settings(&settings).unwrap();

        let loaded = db.load_settings().unwrap();
        assert_eq!(loaded.recent_folders, entries);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn recent_folders_corrupt_json_falls_back_to_empty() {
        let (db, path) = temp_db("recent_folders_corrupt");
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                params!["recent_folders", "{not valid json"],
            )
            .unwrap();
        }

        let loaded = db.load_settings().unwrap();
        assert!(loaded.recent_folders.is_empty());

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn sort_direction_roundtrip_and_invalid_guard() {
        let mut s = AppSettings::default();
        s.sort_order = "rating".to_string();
        s.sort_direction = "desc".to_string();
        let map: std::collections::HashMap<_, _> = settings_pairs(&s).into_iter().collect();
        assert_eq!(map.get("sort_direction").map(String::as_str), Some("desc"));
        assert_eq!(map.len(), 15);

        let mut restored = AppSettings::default();
        for (k, v) in &map {
            apply_setting(&mut restored, k, v);
        }
        assert_eq!(restored.sort_direction, "desc");

        apply_setting(&mut restored, "sort_direction", "sideways");
        assert_eq!(restored.sort_direction, "desc", "非法方向值必须忽略");
    }

    #[test]
    fn legacy_db_without_sort_direction_falls_back_by_sort_order() {
        let dir = std::env::temp_dir().join(format!(
            "gallery-sort-dir-test-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        {
            let db = Database::open(&dir).unwrap();
            let mut s = AppSettings::default();
            s.sort_order = "rating".to_string();
            s.sort_direction = "desc".to_string();
            db.save_settings(&s).unwrap();
            db.conn
                .lock()
                .unwrap()
                .execute("DELETE FROM settings WHERE key = 'sort_direction'", [])
                .unwrap();

            let loaded = db.load_settings().unwrap();
            assert_eq!(loaded.sort_order, "rating");
            assert_eq!(
                loaded.sort_direction, "desc",
                "老库星级排序缺方向键必须回落降序"
            );

            db.save_settings(&AppSettings { sort_order: "filename".to_string(), ..AppSettings::default() }).unwrap();
            db.conn
                .lock()
                .unwrap()
                .execute("DELETE FROM settings WHERE key = 'sort_direction'", [])
                .unwrap();
            let loaded2 = db.load_settings().unwrap();
            assert_eq!(loaded2.sort_direction, "asc", "非星级老库缺方向键回落升序");
        }
        let _ = std::fs::remove_file(&dir);
    }

    #[test]
    fn external_editors_roundtrip_and_corrupt_json_guard() {
        let (db, path) = temp_db("external_editors_roundtrip");
        assert!(db.load_settings().unwrap().external_editors.is_empty());

        let mut s = AppSettings::default();
        s.external_editors = vec![
            ExternalEditorProfile {
                id: "ps".to_string(),
                name: "Adobe Photoshop".to_string(),
                path: r"C:\Adobe\Photoshop.exe".to_string(),
                is_default: true,
            },
            ExternalEditorProfile {
                id: "lr".to_string(),
                name: "Lightroom".to_string(),
                path: r"C:\Adobe\Lightroom.exe".to_string(),
                is_default: false,
            },
        ];
        db.save_settings(&s).unwrap();

        let mut loaded = db.load_settings().unwrap();
        assert_eq!(loaded.external_editors, s.external_editors);

        apply_setting(&mut loaded, "external_editors", "{not-valid-json");
        assert_eq!(
            loaded.external_editors, s.external_editors,
            "损坏 JSON 不得覆盖已加载的外部编辑器列表"
        );

        let _ = std::fs::remove_file(&path);
    }
}
