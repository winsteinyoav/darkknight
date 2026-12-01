//! Read-only headless SDK benchmark & interactive HTML scorecard CLI (`v0.31.0`).
//! Strictly read-only on `<photos_dir>`. Temporary catalog state lives under `<out>/.eval_catalog/`.
//! Usage: `cargo run --release --no-default-features --example sdk_eval -- <photos_dir> --sample 500 --out ./eval_out`

use std::collections::{BTreeMap, HashMap, HashSet};
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use darkknight_lib::sdk::{Catalog, Photo, SimilarGroupKind, SimilarityConfig};
use rayon::prelude::*;

#[derive(Clone)]
struct EvalRow {
    id: String,
    name: String,
    rel: String,
    dims: (u32, u32),
    m: [f64; 11],
    shallow: bool,
    scene: String,
    delta: f64,
    edits: [f64; 11],
}

type SimRow = (String, &'static str, u8, u32, String, Vec<String>);

fn parse_args() -> Result<(PathBuf, PathBuf, Option<usize>, u64), String> {
    let (mut dir, mut out, mut sample, mut seed) =
        (None, PathBuf::from("./eval_out"), Some(500), 42);
    let mut args = env::args().skip(1);
    while let Some(arg) = args.next() {
        let (k, eq) = arg
            .split_once('=')
            .map_or((arg.as_str(), None), |(a, b)| (a, Some(b)));
        let mut take = || {
            eq.map(str::to_string)
                .or_else(|| args.next())
                .ok_or_else(|| format!("Missing {k}"))
        };
        match k {
            "--all" => sample = None,
            "--sample" => sample = Some(take()?.parse().map_err(|_| "Invalid --sample")?),
            "--out" => out = PathBuf::from(take()?),
            "--seed" => seed = take()?.parse().map_err(|_| "Invalid --seed")?,
            _ if !arg.starts_with("--") && dir.is_none() => dir = Some(PathBuf::from(arg)),
            _ => {}
        }
    }
    let dir = dir.ok_or(
        "Usage: sdk_eval <photos_dir> [--sample 500|--all] [--out ./eval_out] [--seed 42]",
    )?;
    if !dir.is_dir() {
        return Err(format!("Photos dir not found: {}", dir.display()));
    }
    Ok((dir, out, sample, seed))
}

fn round_robin<T: Clone>(lists: &[Vec<T>], cap: usize) -> Vec<T> {
    let (mut out, mut r) = (Vec::with_capacity(cap), 0usize);
    while out.len() < cap {
        let before = out.len();
        for list in lists {
            if let Some(item) = list.get(r) {
                out.push(item.clone());
                if out.len() >= cap {
                    return out;
                }
            }
        }
        if out.len() == before {
            break;
        }
        r += 1;
    }
    out
}

fn stratified_keep_ids(photos: &[Photo], limit: usize, seed: u64) -> HashSet<String> {
    let mut by_dir: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for p in photos {
        let dir = Path::new(p.file_path())
            .parent()
            .map(|d| d.to_string_lossy().into_owned())
            .unwrap_or_default();
        by_dir.entry(dir).or_default().push(p.id().to_string());
    }
    let mut rng = (seed ^ 0xa076_1d64_78bd_642f).max(1);
    let lists: Vec<Vec<String>> = by_dir
        .into_values()
        .map(|mut ids| {
            ids.sort();
            for i in (1..ids.len()).rev() {
                rng ^= rng << 13;
                rng ^= rng >> 7;
                rng ^= rng << 17;
                ids.swap(i, (rng as usize) % (i + 1));
            }
            ids
        })
        .collect();
    round_robin(&lists, limit).into_iter().collect()
}

fn eval_photo(p: &mut Photo, root: &Path) -> Result<EvalRow, String> {
    let f = p.focus_analysis()?;
    let m = [
        p.sharpness()?,
        f.subject_sharpness,
        p.blurriness()?,
        p.motion_blur()?,
        f.bokeh_fraction,
        p.overexposed()?,
        p.blown_highlights()?,
        p.underexposed()?,
        p.crushed_shadows()?,
        p.dynamic_range_stops()?,
        p.noise_level()?,
    ];
    let (shallow, scene) = (p.has_shallow_dof()?, p.scene_class()?.label().to_string());
    let _ = p.auto_adjust(1.0);
    let e = [
        p.temperature(),
        p.tint(),
        p.exposure(),
        p.contrast(),
        p.highlights(),
        p.shadows(),
        p.whites(),
        p.blacks(),
        p.vibrance(),
        p.clarity(),
        p.dehaze(),
    ];
    let wt = [1.0, 1.0, 35.0, 0.7, 0.5, 0.5, 0.4, 0.4, 0.5, 0.6, 0.8];
    let delta = e.iter().zip(wt).map(|(v, w)| v.abs() * w).sum();
    let rel = Path::new(p.file_path())
        .strip_prefix(root)
        .unwrap_or_else(|_| Path::new(p.file_name()));
    Ok(EvalRow {
        id: p.id().to_string(),
        name: p.file_name().to_string(),
        rel: rel.to_string_lossy().replace('\\', "/"),
        dims: (p.width(), p.height()),
        m,
        shallow,
        scene,
        delta,
        edits: e,
    })
}

fn pct_json(rows: &[EvalRow], idx: usize) -> String {
    let mut vals: Vec<f64> = rows.iter().map(|r| r.m[idx]).collect();
    if vals.is_empty() {
        return "{\"p05\":0,\"p25\":0,\"p50\":0,\"p75\":0,\"p95\":0}".to_string();
    }
    vals.sort_by(f64::total_cmp);
    let n = vals.len();
    let p = [0.05, 0.25, 0.50, 0.75, 0.95].map(|q| {
        let v = vals[(((n - 1) as f64 * q).round() as usize).min(n - 1)];
        if v.is_finite() {
            v
        } else {
            0.0
        }
    });
    format!(
        "{{\"p05\":{:.2},\"p25\":{:.2},\"p50\":{:.2},\"p75\":{:.2},\"p95\":{:.2}}}",
        p[0], p[1], p[2], p[3], p[4]
    )
}

fn jstr(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

fn row_json(r: &EvalRow, winner: Option<bool>) -> String {
    let (m, e, (w, h)) = (r.m, r.edits, r.dims);
    let (id, nm, rel, sc) = (jstr(&r.id), jstr(&r.name), jstr(&r.rel), jstr(&r.scene));
    let thumb = jstr(&format!("thumbs/{}.jpg", r.id));
    let win = winner
        .map(|b| format!(",\"isWinner\":{b}"))
        .unwrap_or_default();
    let (sd, ad) = (r.shallow, r.delta);
    format!(
        "{{\"id\":{id},\"fileName\":{nm},\"relativePath\":{rel},\"thumb\":{thumb},\"width\":{w},\"height\":{h},\"sharpness\":{:.2},\"subjectSharpness\":{:.2},\"blurriness\":{:.2},\"motionBlur\":{:.2},\"bokehFraction\":{:.2},\"hasShallowDof\":{sd},\"overexposed\":{:.2},\"blownHighlights\":{:.2},\"underexposed\":{:.2},\"crushedShadows\":{:.2},\"dynamicRangeStops\":{:.2},\"noiseLevel\":{:.2},\"scene\":{sc},\"autoDelta\":{ad:.2},\"autoEdits\":{{\"temperature\":{:.2},\"tint\":{:.2},\"exposure\":{:.2},\"contrast\":{:.2},\"highlights\":{:.2},\"shadows\":{:.2},\"whites\":{:.2},\"blacks\":{:.2},\"vibrance\":{:.2},\"clarity\":{:.2},\"dehaze\":{:.2}}}{win}}}",
        m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8], m[9], m[10],
        e[0], e[1], e[2], e[3], e[4], e[5], e[6], e[7], e[8], e[9], e[10]
    )
}

fn top_by(
    rows: &[EvalRow],
    cap: usize,
    keep: fn(&EvalRow) -> bool,
    score: fn(&EvalRow) -> f64,
) -> Vec<EvalRow> {
    let mut v: Vec<&EvalRow> = rows.iter().filter(|r| keep(r)).collect();
    v.sort_by(|a, b| {
        score(b)
            .total_cmp(&score(a))
            .then_with(|| a.name.cmp(&b.name))
    });
    v.into_iter().take(cap).cloned().collect()
}

fn main() -> Result<(), String> {
    let (photos_dir, out_dir, sample, seed) = parse_args()?;
    let started = Instant::now();
    let (cat_dir, thumbs) = (out_dir.join(".eval_catalog"), out_dir.join("thumbs"));
    fs::create_dir_all(&thumbs)
        .map_err(|e| format!("Failed creating {}: {e}", thumbs.display()))?;

    let t_scan = Instant::now();
    let mut catalog = Catalog::open(cat_dir.join("catalog.db"), cat_dir.join("cache"))?;
    catalog.import_folder(&photos_dir)?;
    let discovered = catalog.len();
    if let Some(limit) = sample.filter(|&n| n > 0 && discovered > n) {
        let keep = stratified_keep_ids(catalog.photos(), limit, seed);
        for p in catalog.photos_mut() {
            if !keep.contains(p.id()) {
                p.remove_from_catalog();
            }
        }
    }
    let scan_ms = t_scan.elapsed().as_millis() as u64;

    let t_m = Instant::now();
    let pre = catalog.precompute_metrics();
    let metrics_ms = t_m.elapsed().as_millis() as u64;

    let t_s = Instant::now();
    let (mut sim_rows, mut dup_n, mut burst_n, mut grouped): (Vec<SimRow>, _, _, _) =
        (Vec::new(), 0, 0, 0);
    for mut g in catalog.similar_photo_iteration(SimilarityConfig::default())? {
        let kind = if g.kind() == SimilarGroupKind::Duplicate {
            dup_n += 1;
            "Duplicate"
        } else {
            burst_n += 1;
            "Burst"
        };
        grouped += g.len();
        let win = g.sharpest().map(|p| p.id().to_string()).unwrap_or_default();
        sim_rows.push((
            g.id().to_string(),
            kind,
            g.similarity_pct(),
            g.max_hamming(),
            win,
            g.photo_ids(),
        ));
    }
    let sim_ms = t_s.elapsed().as_millis() as u64;

    let t_a = Instant::now();
    let eval_results: Vec<Result<EvalRow, String>> = catalog
        .photos_mut()
        .par_iter_mut()
        .filter(|p| !p.is_removed())
        .map(|p| eval_photo(p, &photos_dir))
        .collect();
    let (mut rows, mut failed) = (Vec::with_capacity(pre), 0usize);
    for res in eval_results {
        match res {
            Ok(r) => rows.push(r),
            Err(_) => failed += 1,
        }
    }
    let auto_ms = t_a.elapsed().as_millis() as u64;

    let b_blur = top_by(&rows, 25, |_| true, |r| r.m[2]);
    let b_border = top_by(
        &rows,
        25,
        |r| (40.0..=70.0).contains(&r.m[2]),
        |r| -(r.m[2] - 55.0).abs(),
    );
    let b_dof = top_by(&rows, 25, |r| r.shallow, |r| r.m[4]);
    let b_over = top_by(&rows, 25, |_| true, |r| r.m[5]);
    let b_under = top_by(&rows, 25, |_| true, |r| r.m[7]);
    let b_motion = top_by(&rows, 25, |_| true, |r| r.m[3]);
    let mut by_sc: BTreeMap<&str, Vec<EvalRow>> = BTreeMap::new();
    rows.iter()
        .for_each(|r| by_sc.entry(r.scene.as_str()).or_default().push(r.clone()));
    let sc_lists: Vec<Vec<EvalRow>> = by_sc
        .into_values()
        .map(|mut v| {
            v.sort_by(|a, b| b.delta.total_cmp(&a.delta));
            v
        })
        .collect();
    let b_auto = round_robin(&sc_lists, 20);
    sim_rows.sort_by(|a, b| b.5.len().cmp(&a.5.len()).then_with(|| a.3.cmp(&b.3)));
    sim_rows.truncate(20);

    let mut mined: HashSet<String> = [
        &b_blur, &b_border, &b_dof, &b_over, &b_under, &b_motion, &b_auto,
    ]
    .into_iter()
    .flatten()
    .map(|r| r.id.clone())
    .collect();
    mined.extend(sim_rows.iter().flat_map(|g| g.5.iter().cloned()));
    catalog
        .photos()
        .par_iter()
        .filter(|p| mined.contains(p.id()))
        .for_each(|p| {
            let _ = p
                .preview_jpeg_bytes(360, 80)
                .map(|b| fs::write(thumbs.join(format!("{}.jpg", p.id())), b));
        });

    let by_id: HashMap<&str, &EvalRow> = rows.iter().map(|r| (r.id.as_str(), r)).collect();
    let mut sc_hist: BTreeMap<&str, usize> = BTreeMap::new();
    for r in &rows {
        *sc_hist.entry(r.scene.as_str()).or_default() += 1;
    }
    let (analyzed, total_ms) = (rows.len(), started.elapsed().as_millis() as u64);
    let ms_per = if analyzed > 0 {
        metrics_ms as f64 / analyzed as f64
    } else {
        0.0
    };
    let pps = if metrics_ms > 0 {
        analyzed as f64 / (metrics_ms as f64 / 1000.0)
    } else {
        0.0
    };
    let epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let arr = |v: &[EvalRow]| {
        format!(
            "[{}]",
            v.iter()
                .map(|r| row_json(r, None))
                .collect::<Vec<_>>()
                .join(",")
        )
    };
    let sc_j = sc_hist
        .iter()
        .map(|(k, v)| format!("{}:{v}", jstr(k)))
        .collect::<Vec<_>>()
        .join(",");
    let sim_j = sim_rows.iter().map(|(id, kind, sp, mh, win, mems)| {
        let ms = mems.iter().filter_map(|m| by_id.get(m.as_str()).map(|r| row_json(r, Some(m == win)))).collect::<Vec<_>>().join(",");
        format!("{{\"id\":{},\"kind\":{},\"similarityPct\":{sp},\"maxHamming\":{mh},\"winnerId\":{},\"members\":[{ms}]}}", jstr(id), jstr(kind), jstr(win))
    }).collect::<Vec<_>>().join(",");
    let (src_j, sample_n, g_cnt) = (
        jstr(&photos_dir.to_string_lossy()),
        sample.unwrap_or(discovered),
        dup_n + burst_n,
    );
    let (p_sh, p_bl, p_ov, p_un, p_ns, p_dr) = (
        pct_json(&rows, 0),
        pct_json(&rows, 2),
        pct_json(&rows, 5),
        pct_json(&rows, 7),
        pct_json(&rows, 10),
        pct_json(&rows, 9),
    );
    let json = format!(
        "{{\"schemaVersion\":\"1.0\",\"engine\":\"rust-sdk\",\"generatedAt\":\"epoch:{epoch}\",\"sourceDir\":{src_j},\"sampleSize\":{sample_n},\"discoveredTotal\":{discovered},\"analyzedCount\":{analyzed},\"failedCount\":{failed},\"seed\":{seed},\"timing\":{{\"scanMs\":{scan_ms},\"metricsMs\":{metrics_ms},\"similarityMs\":{sim_ms},\"autoAdjustMs\":{auto_ms},\"totalMs\":{total_ms},\"msPerPhoto\":{ms_per:.2},\"photosPerSec\":{pps:.2}}},\"percentiles\":{{\"sharpness\":{p_sh},\"blurriness\":{p_bl},\"overexposed\":{p_ov},\"underexposed\":{p_un},\"noiseLevel\":{p_ns},\"dynamicRangeStops\":{p_dr}}},\"sceneHistogram\":{{{sc_j}}},\"similaritySummary\":{{\"groupCount\":{g_cnt},\"duplicateGroupCount\":{dup_n},\"burstGroupCount\":{burst_n},\"groupedPhotoCount\":{grouped}}},\"buckets\":{{\"most_blurry\":{},\"borderline_focus\":{},\"shallow_dof_candidates\":{},\"most_overexposed\":{},\"most_underexposed\":{},\"high_motion_blur\":{},\"strongest_auto_adjust\":{}}},\"similarGroups\":[{sim_j}]}}",
        arr(&b_blur), arr(&b_border), arr(&b_dof), arr(&b_over), arr(&b_under), arr(&b_motion), arr(&b_auto)
    );
    fs::write(out_dir.join("eval_metrics.json"), &json)
        .map_err(|e| format!("Write JSON failed: {e}"))?;
    fs::write(
        out_dir.join("eval_report.html"),
        HTML_TEMPLATE.replace("__EVAL_JSON__", &json.replace("</", "<\\/")),
    )
    .map_err(|e| format!("Write HTML failed: {e}"))?;
    println!("DarkKnight SDK Eval: {analyzed}/{discovered} photos ({pps:.1} img/s, {ms_per:.2} ms/img) -> {}", out_dir.display());
    Ok(())
}

const HTML_TEMPLATE: &str = r##"<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>DarkKnight SDK Eval Scorecard</title><style>:root{--bg:#0d0e11;--panel:#16181e;--card:#1c1f27;--bdr:#2b303c;--txt:#e6e8ee;--mut:#8d96a8;--acc:#5b9bff;--ok:#2ecc71;--bad:#ef5350;--warn:#f5b041}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:13px/1.45 system-ui,-apple-system,sans-serif}header{position:sticky;top:0;z-index:20;background:rgba(13,14,17,.94);backdrop-filter:blur(8px);border-bottom:1px solid var(--bdr);padding:12px 18px;display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between}.cal{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.pill{background:var(--card);border:1px solid var(--bdr);border-radius:999px;padding:4px 10px;font-size:12px}.btn{background:var(--card);color:var(--txt);border:1px solid var(--bdr);border-radius:6px;padding:6px 10px;cursor:pointer;font-size:12px}.btn.pri{background:var(--acc);color:#08101c;border-color:var(--acc);font-weight:600}main{max-width:1440px;margin:0 auto;padding:16px 18px 40px}.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:10px;margin-bottom:14px}.kpi,.box,.grp{background:var(--panel);border:1px solid var(--bdr);border-radius:8px;padding:10px 12px}.kpi b{display:block;font-size:18px;margin-top:2px}.kpi span,.meta{color:var(--mut);font-size:11px;word-break:break-all}.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;margin-bottom:16px}.bar-row{display:grid;grid-template-columns:110px 1fr 48px;gap:8px;align-items:center;margin:4px 0;font-size:12px}.bar{height:8px;background:#232734;border-radius:4px;overflow:hidden}.bar i{display:block;height:100%;background:var(--acc)}.tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:14px}.tab{background:var(--panel);border:1px solid var(--bdr);color:var(--mut);border-radius:6px;padding:6px 10px;cursor:pointer}.tab.on{background:var(--acc);color:#08101c;border-color:var(--acc);font-weight:600}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:12px}.card{background:var(--card);border:1px solid var(--bdr);border-radius:8px;overflow:hidden;display:flex;flex-direction:column;outline:none}.card:focus,.card.sel{box-shadow:0 0 0 2px var(--acc)}.card.j-ok{border-color:var(--ok)}.card.j-fp{border-color:var(--bad)}.card.j-edge{border-color:var(--warn)}.card img{width:100%;height:190px;object-fit:contain;background:#08090b}.body{padding:10px;display:flex;flex-direction:column;gap:6px;flex:1}.chips{display:flex;flex-wrap:wrap;gap:4px}.chip{background:#12141a;border:1px solid var(--bdr);border-radius:4px;padding:2px 6px;font-size:11px}.acts{display:grid;grid-template-columns:1fr 1fr 1fr;gap:5px;margin-top:auto}.acts button{padding:5px 4px;border-radius:5px;border:1px solid var(--bdr);background:#12141a;color:var(--txt);cursor:pointer;font-size:11px}.acts button.a-ok{background:#143822;border-color:var(--ok);color:#a7f3c9}.acts button.a-fp{background:#3d1616;border-color:var(--bad);color:#ffc2c2}.acts button.a-edge{background:#3b2c12;border-color:var(--warn);color:#fde3a7}.grp{margin-bottom:14px}</style></head><body><header><div><strong>DarkKnight SDK Eval Scorecard</strong> <span id="sub" style="color:var(--mut);margin-left:8px"></span></div><div class="cal"><span class="pill" id="cal-n">Labeled: 0</span><span class="pill" id="cal-p">Precision: —</span><span class="pill" id="cal-c">CFCR: —</span><span class="pill" title="Click card then press 1/2/3">Keys: 1/2/3</span><button class="btn pri" id="dl">Download labels.json</button><button class="btn" id="clr">Clear</button></div></header><main><div class="kpis" id="kpis"></div><div class="charts" id="charts"></div><div class="tabs" id="tabs"></div><div id="view"></div></main><script>
const D=__EVAL_JSON__,KEY='dk_eval_labels_'+(D.sourceDir||'default'),L=JSON.parse(localStorage.getItem(KEY)||'{}'),TABS=[['most_blurry','Most Blurry'],['borderline_focus','Borderline Focus'],['shallow_dof_candidates','Shallow DOF'],['most_overexposed','Most Overexposed'],['most_underexposed','Most Underexposed'],['high_motion_blur','Motion Blur'],['similar_groups','Similar / Burst Groups'],['strongest_auto_adjust','Auto Mode Before/After']];let cur=TABS[0][0],selKey=null;const esc=s=>String(s).replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m])),save=()=>{localStorage.setItem(KEY,JSON.stringify(L));updateCal();};
function updateCal(){let ok=0,fp=0,ed=0,cf=0,cd=0;const per={};for(const [k,v] of Object.entries(L)){const b=k.split('::')[0];per[b]=per[b]||{ok:0,fp:0,ed:0};if(v==='correct'){ok++;per[b].ok++;}else if(v==='false_positive'){fp++;per[b].fp++;}else if(v==='edge_case'){ed++;per[b].ed++;}if(['most_blurry','most_overexposed','most_underexposed'].includes(b)&&v!=='edge_case'){cd++;if(v==='false_positive')cf++;}}document.getElementById('cal-n').textContent=`Labeled: ${ok+fp+ed} (✓${ok} ✗${fp} !${ed})`;document.getElementById('cal-p').textContent='Precision: '+(ok+fp?((ok/(ok+fp))*100).toFixed(1)+'%':'—');document.getElementById('cal-c').textContent='CFCR: '+(cd?((cf/cd)*100).toFixed(1)+'%':'—');document.querySelectorAll('.tab').forEach(el=>{const s=per[el.dataset.b];el.textContent=el.dataset.l+(s&&s.ok+s.fp?` · ${Math.round(100*s.ok/(s.ok+s.fp))}%`:'');});}function setJudge(b,id,val){const k=b+'::'+id;if(L[k]===val)delete L[k];else L[k]=val;selKey=k;save();renderView();}
function cardHtml(b,p){const k=b+'::'+p.id,j=L[k]||'',cls=(j==='correct'?'j-ok':j==='false_positive'?'j-fp':j==='edge_case'?'j-edge':'')+(selKey===k?' sel':''),e=p.autoEdits||{};const autoTxt=b==='strongest_auto_adjust'?`<div class="chips"><span class="chip">Δ ${p.autoDelta}</span><span class="chip">Exp ${e.exposure}</span><span class="chip">WB ${e.temperature}/${e.tint}</span><span class="chip">Hi ${e.highlights} Sh ${e.shadows}</span></div>`:'';const img=p.afterThumb&&b==='strongest_auto_adjust'?`<div style="display:grid;grid-template-columns:1fr 1fr;gap:2px;background:#08090b"><img src="${esc(p.thumb)}" title="Before"><img src="${esc(p.afterThumb)}" title="After"></div>`:`<img src="${esc(p.thumb)}" loading="lazy">`;return `<div class="card ${cls}" tabindex="0" onclick="selKey='${esc(k)}'">${img}<div class="body"><strong>${esc(p.fileName)}${p.isWinner?' ★ Sharpest':''}</strong><div class="meta">${esc(p.relativePath)} (${p.width}×${p.height})</div><div class="chips"><span class="chip">Sharp ${p.sharpness}</span><span class="chip">Blur ${p.blurriness}</span><span class="chip">Over ${p.overexposed}%</span><span class="chip">Under ${p.underexposed}%</span><span class="chip">Motion ${p.motionBlur}</span><span class="chip">Scene: ${esc(p.scene)}</span></div>${autoTxt}<div class="acts"><button class="${j==='correct'?'a-ok':''}" onclick="event.stopPropagation();setJudge('${b}','${esc(p.id)}','correct')">✓ Correct</button><button class="${j==='false_positive'?'a-fp':''}" onclick="event.stopPropagation();setJudge('${b}','${esc(p.id)}','false_positive')">✗ False Pos</button><button class="${j==='edge_case'?'a-edge':''}" onclick="event.stopPropagation();setJudge('${b}','${esc(p.id)}','edge_case')">! Edge Case</button></div></div></div>`;}
function renderView(){const v=document.getElementById('view');if(cur==='similar_groups'){const gs=D.similarGroups||[];v.innerHTML=gs.length?gs.map(g=>`<div class="grp"><div style="margin-bottom:8px"><strong>${esc(g.id)} · ${esc(g.kind)} (${g.members.length} photos · ${g.similarityPct}% · maxH=${g.maxHamming})</strong></div><div class="grid">${g.members.map(p=>cardHtml('similar_groups',p)).join('')}</div></div>`).join(''):'<p class="meta">No similarity groups found.</p>';return;}const items=(D.buckets&&D.buckets[cur])||[];v.innerHTML=items.length?`<div class="grid">${items.map(p=>cardHtml(cur,p)).join('')}</div>`:'<p class="meta">No photos matched this bucket.</p>';}
window.addEventListener('keydown',ev=>{if(!selKey||ev.target.tagName==='INPUT')return;const m={'1':'correct','2':'false_positive','3':'edge_case'}[ev.key];if(m){const [b,id]=selKey.split('::');setJudge(b,id,m);}});document.getElementById('sub').textContent=`${D.engine} · ${D.sourceDir}`;document.getElementById('kpis').innerHTML=[['Analyzed / Total',`${D.analyzedCount} / ${D.discoveredTotal}`],['Throughput',`${D.timing.photosPerSec} img/s (${D.timing.msPerPhoto} ms)`],['Median Sharp / Blur',`${D.percentiles.sharpness.p50} / ${D.percentiles.blurriness.p50}`],['Similar Groups',`${D.similaritySummary.groupCount} (${D.similaritySummary.duplicateGroupCount} dup · ${D.similaritySummary.burstGroupCount} burst)`],['Total Elapsed',`${(D.timing.totalMs/1000).toFixed(2)} s`]].map(([k,v])=>`<div class="kpi"><span>${k}</span><b>${esc(v)}</b></div>`).join('');
const sh=D.sceneHistogram||{},smax=Math.max(1,...Object.values(sh)),pr=D.percentiles;document.getElementById('charts').innerHTML=`<div class="box"><strong>Scene Distribution</strong>${Object.entries(sh).map(([k,v])=>`<div class="bar-row"><span>${esc(k)}</span><div class="bar"><i style="width:${(v/smax*100).toFixed(1)}%"></i></div><span>${v}</span></div>`).join('')}</div><div class="box"><strong>Percentiles (p05 / p25 / p50 / p75 / p95)</strong>${Object.entries(pr).map(([k,o])=>`<div class="bar-row"><span>${esc(k)}</span><div class="bar"><i style="width:${Math.min(100,o.p50)}%"></i></div><span>${o.p50}</span></div><div class="meta" style="margin:-2px 0 4px 118px">${o.p05} / ${o.p25} / <b>${o.p50}</b> / ${o.p75} / ${o.p95}</div>`).join('')}</div>`;document.getElementById('tabs').innerHTML=TABS.map(([id,lbl])=>`<button class="tab ${id===cur?'on':''}" data-b="${id}" data-l="${lbl}">${lbl}</button>`).join('');document.querySelectorAll('.tab').forEach(b=>b.onclick=()=>{cur=b.dataset.b;document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('on',x===b));renderView();});
document.getElementById('dl').onclick=()=>{const out={schemaVersion:'1.0',sourceDir:D.sourceDir,engine:D.engine,exportedAt:new Date().toISOString(),labels:Object.entries(L).map(([k,judgment])=>{const [bucket,photoId]=k.split('::');return{bucket,photoId,judgment};})};const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify(out,null,2)],{type:'application/json'}));a.download='labels.json';a.click();};document.getElementById('clr').onclick=()=>{if(confirm('Clear all saved judgments?')){for(const k of Object.keys(L))delete L[k];save();renderView();}};updateCal();renderView();</script></body></html>"##;
