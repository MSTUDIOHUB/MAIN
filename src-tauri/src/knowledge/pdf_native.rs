use super::quality::{evaluate_text_quality, TextQualityReport};
use std::path::Path;

#[derive(Debug, Clone)]
pub struct NativePdfPage {
    pub page: usize,
    pub text: String,
    pub heading: Option<String>,
    pub used_ocr: bool,
    pub quality: TextQualityReport,
}

#[derive(Debug, Clone)]
pub struct NativePdfDocument {
    pub title: Option<String>,
    pub page_count: usize,
    pub pages: Vec<NativePdfPage>,
    /// (title, level, 1-based page number)
    pub outline: Vec<(String, usize, usize)>,
}

#[cfg(target_os = "macos")]
#[link(name = "PDFKit", kind = "framework")]
extern "C" {}

#[cfg(target_os = "macos")]
#[link(name = "Vision", kind = "framework")]
extern "C" {}

#[cfg(target_os = "macos")]
pub fn extract_pdf_macos(
    path: &Path,
    enable_ocr: bool,
    max_ocr_pages: usize,
) -> Result<NativePdfDocument, String> {
    use objc2::msg_send;
    use objc2::rc::{autoreleasepool, Retained};
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::ClassType;
    use objc2_foundation::{NSArray, NSData, NSDictionary, NSError, NSRect, NSSize, NSString};
    use std::collections::BTreeMap;

    let bytes = std::fs::read(path).map_err(|e| format!("读取 PDF 文件失败: {e}"))?;
    if bytes.is_empty() {
        return Err("PDF 文件为空".into());
    }

    autoreleasepool(|_| {
        let pdf_doc_cls = AnyClass::get(c"PDFDocument")
            .ok_or_else(|| "macOS PDFKit 框架不可用".to_string())?;
        let ns_data = NSData::with_bytes(&bytes);
        let doc: Option<Retained<AnyObject>> = unsafe {
            let alloc: *mut AnyObject = msg_send![pdf_doc_cls, alloc];
            if alloc.is_null() {
                None
            } else {
                let init: *mut AnyObject = msg_send![alloc, initWithData: &*ns_data];
                Retained::from_raw(init)
            }
        };
        let Some(doc) = doc else {
            return Err("PDFKit 无法解析该 PDF 文件".into());
        };

        let is_locked: bool = unsafe { msg_send![&*doc, isLocked] };
        if is_locked {
            return Err("该 PDF 已加密锁定，需要密码才能读取。".into());
        }

        let page_count: usize = unsafe { msg_send![&*doc, pageCount] };
        let title = extract_pdf_title(&doc);

        let mut outline = Vec::new();
        let mut page_headings: BTreeMap<usize, String> = BTreeMap::new();
        let root_outline: Option<Retained<AnyObject>> = unsafe { msg_send![&*doc, outlineRoot] };
        if let Some(root) = root_outline {
            let mut stack = Vec::new();
            walk_pdf_outline(&doc, &root, 0, &mut stack, &mut outline, &mut page_headings);
        }

        let mut pages = Vec::with_capacity(page_count);
        let mut ocr_used_count = 0usize;
        let mut active_heading: Option<String> = None;

        for idx in 0..page_count {
            let page_num = idx + 1;
            if let Some(h) = page_headings.get(&page_num) {
                active_heading = Some(h.clone());
            }
            let page: Option<Retained<AnyObject>> = unsafe { msg_send![&*doc, pageAtIndex: idx] };
            let Some(page) = page else {
                continue;
            };
            let raw_ns: Option<Retained<NSString>> = unsafe { msg_send![&*page, string] };
            let mut text = raw_ns.map(|s| s.to_string()).unwrap_or_default();
            let mut quality = evaluate_text_quality(&text);
            let mut used_ocr = false;

            if enable_ocr && (quality.is_empty || quality.is_garbled) && ocr_used_count < max_ocr_pages {
                if let Some(ocr_text) = ocr_pdf_page_vision(&page) {
                    ocr_used_count += 1;
                    let ocr_quality = evaluate_text_quality(&ocr_text);
                    if !ocr_quality.is_empty && !ocr_quality.is_garbled && ocr_quality.score > quality.score {
                        text = ocr_text;
                        quality = ocr_quality;
                        used_ocr = true;
                    }
                }
            }

            pages.push(NativePdfPage {
                page: page_num,
                text,
                heading: active_heading.clone(),
                used_ocr,
                quality,
            });
        }

        fn extract_pdf_title(doc: &AnyObject) -> Option<String> {
            let attrs: Option<Retained<NSDictionary<NSString, AnyObject>>> =
                unsafe { msg_send![doc, documentAttributes] };
            let attrs = attrs?;
            let key = NSString::from_str("Title");
            let val = attrs.objectForKey(&key)?;
            let is_str: bool = unsafe { msg_send![&*val, isKindOfClass: NSString::class()] };
            if !is_str {
                return None;
            }
            let title_ns: Retained<NSString> = unsafe { Retained::cast_unchecked(val) };
            let trimmed = title_ns.to_string().trim().to_string();
            if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("untitled") {
                None
            } else {
                Some(trimmed)
            }
        }

        fn walk_pdf_outline(
            doc: &AnyObject,
            node: &AnyObject,
            depth: usize,
            stack: &mut Vec<String>,
            outline: &mut Vec<(String, usize, usize)>,
            page_headings: &mut BTreeMap<usize, String>,
        ) {
            if depth > 16 || outline.len() >= 500 {
                return;
            }
            let count: usize = unsafe { msg_send![node, numberOfChildren] };
            for i in 0..count {
                if outline.len() >= 500 {
                    break;
                }
                let child: Option<Retained<AnyObject>> =
                    unsafe { msg_send![node, childAtIndex: i] };
                let Some(child) = child else {
                    continue;
                };
                let label_ns: Option<Retained<NSString>> = unsafe { msg_send![&*child, label] };
                let label = label_ns
                    .map(|s| s.to_string().trim().to_string())
                    .unwrap_or_default();
                let pushed = !label.is_empty();
                if pushed {
                    stack.push(label);
                }
                let dest: Option<Retained<AnyObject>> = unsafe { msg_send![&*child, destination] };
                if let Some(dest) = dest {
                    let page: Option<Retained<AnyObject>> = unsafe { msg_send![&*dest, page] };
                    if let Some(page) = page {
                        let page_idx: usize = unsafe { msg_send![doc, indexForPage: &*page] };
                        if page_idx != usize::MAX && !stack.is_empty() {
                            let page_num = page_idx + 1;
                            let crumb = stack.join(" > ");
                            outline.push((crumb.clone(), depth.max(1), page_num));
                            page_headings.entry(page_num).or_insert(crumb);
                        }
                    }
                }
                walk_pdf_outline(doc, &child, depth + 1, stack, outline, page_headings);
                if pushed {
                    stack.pop();
                }
            }
        }

        fn ocr_pdf_page_vision(page: &AnyObject) -> Option<String> {
            let bounds: NSRect = unsafe { msg_send![page, boundsForBox: 0isize] };
            let width = bounds.size.width.abs();
            let height = bounds.size.height.abs();
            if width <= 1.0 || height <= 1.0 {
                return None;
            }
            let max_edge = width.max(height);
            let target_edge = 1800.0_f64.clamp(1000.0, 2400.0);
            let scale = (target_edge / max_edge).clamp(1.0, 4.0);
            let size = NSSize::new((width * scale).round(), (height * scale).round());
            let image: Option<Retained<AnyObject>> =
                unsafe { msg_send![page, thumbnailOfSize: size, forBox: 0isize] };
            let image = image?;
            let tiff_data: Option<Retained<NSData>> = unsafe { msg_send![&*image, TIFFRepresentation] };
            let tiff_data = tiff_data?;

            let handler_cls = AnyClass::get(c"VNImageRequestHandler")?;
            let req_cls = AnyClass::get(c"VNRecognizeTextRequest")?;

            let empty_opts: Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::new();
            let handler: Option<Retained<AnyObject>> = unsafe {
                let alloc: *mut AnyObject = msg_send![handler_cls, alloc];
                if alloc.is_null() {
                    None
                } else {
                    let init: *mut AnyObject =
                        msg_send![alloc, initWithData: &*tiff_data, options: &*empty_opts];
                    Retained::from_raw(init)
                }
            };
            let handler = handler?;

            let request: Option<Retained<AnyObject>> = unsafe {
                let alloc: *mut AnyObject = msg_send![req_cls, alloc];
                if alloc.is_null() {
                    None
                } else {
                    let init: *mut AnyObject = msg_send![alloc, init];
                    Retained::from_raw(init)
                }
            };
            let request = request?;

            unsafe {
                // VNRequestTextRecognitionLevelAccurate = 0
                let _: () = msg_send![&*request, setRecognitionLevel: 0isize];
                let _: () = msg_send![&*request, setUsesLanguageCorrection: true];
                let l1 = NSString::from_str("zh-Hans");
                let l2 = NSString::from_str("zh-Hant");
                let l3 = NSString::from_str("en-US");
                let langs = NSArray::from_slice(&[&*l1, &*l2, &*l3]);
                let _: () = msg_send![&*request, setRecognitionLanguages: &*langs];
            }

            let reqs = NSArray::from_slice(&[&*request]);
            let mut err_ptr: *mut NSError = std::ptr::null_mut();
            let ok: bool = unsafe {
                msg_send![&*handler, performRequests: &*reqs, error: &mut err_ptr]
            };
            if !ok {
                return None;
            }

            let results: Option<Retained<NSArray<AnyObject>>> = unsafe { msg_send![&*request, results] };
            let results = results?;
            let mut items: Vec<(f64, f64, String)> = Vec::new();
            for obs in results.iter() {
                let bbox: NSRect = unsafe { msg_send![&*obs, boundingBox] };
                let candidates: Option<Retained<NSArray<AnyObject>>> =
                    unsafe { msg_send![&*obs, topCandidates: 1usize] };
                let Some(candidates) = candidates else {
                    continue;
                };
                if candidates.is_empty() {
                    continue;
                }
                let best = candidates.objectAtIndex(0);
                let text_ns: Option<Retained<NSString>> = unsafe { msg_send![&*best, string] };
                if let Some(text_ns) = text_ns {
                    let s = text_ns.to_string().trim().to_string();
                    if !s.is_empty() {
                        // Vision origin is bottom-left; higher y = higher on page.
                        items.push((bbox.origin.y, bbox.origin.x, s));
                    }
                }
            }
            if items.is_empty() {
                return None;
            }
            items.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.total_cmp(&b.1)));

            // Group observations belonging to the same visual line.
            let mut lines: Vec<Vec<(f64, String)>> = Vec::new();
            let mut current_y: Option<f64> = None;
            for (y, x, text) in items {
                if current_y.is_none_or(|cy| (cy - y).abs() > 0.015) {
                    current_y = Some(y);
                    lines.push(vec![(x, text)]);
                } else if let Some(last_line) = lines.last_mut() {
                    last_line.push((x, text));
                }
            }

            let joined = lines
                .into_iter()
                .map(|mut line| {
                    line.sort_by(|a, b| a.0.total_cmp(&b.0));
                    line.into_iter()
                        .map(|(_, t)| t)
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .collect::<Vec<_>>()
                .join("\n");
            Some(joined)
        }

        Ok(NativePdfDocument {
            title,
            page_count,
            pages,
            outline,
        })
    })
}

#[cfg(not(target_os = "macos"))]
pub fn extract_pdf_macos(
    _path: &Path,
    _enable_ocr: bool,
    _max_ocr_pages: usize,
) -> Result<NativePdfDocument, String> {
    Err("PDFKit not available on this platform".into())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    /// Build a minimal single-page valid PDF containing ASCII text.
    fn make_minimal_pdf(text: &str) -> Vec<u8> {
        let escaped = text.replace('\\', "\\\\").replace('(', "\\(").replace(')', "\\)");
        let stream = format!("BT /F1 18 Tf 72 720 Td ({escaped}) Tj ET");
        let objs = [
            "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n".to_string(),
            "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n".to_string(),
            "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n".to_string(),
            format!("4 0 obj << /Length {} >> stream\n{stream}\nendstream endobj\n", stream.len()),
            "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n".to_string(),
        ];
        let mut pdf = b"%PDF-1.4\n".to_vec();
        let mut offsets = vec![0usize];
        for obj in &objs {
            offsets.push(pdf.len());
            pdf.extend_from_slice(obj.as_bytes());
        }
        let xref_pos = pdf.len();
        pdf.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", objs.len() + 1).as_bytes());
        for off in &offsets[1..] {
            pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!("trailer << /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n", objs.len() + 1).as_bytes(),
        );
        pdf
    }

    #[test]
    fn pdfkit_extracts_clean_text_without_python() {
        let dir = tempfile::tempdir().unwrap();
        let pdf_path = dir.path().join("sample.pdf");
        std::fs::write(&pdf_path, make_minimal_pdf("Hello Native PDFKit Knowledge Base")).unwrap();

        let doc = extract_pdf_macos(&pdf_path, true, 5).unwrap();
        assert_eq!(doc.page_count, 1);
        assert!(doc.pages[0].text.contains("Hello Native PDFKit"));
        assert!(!doc.pages[0].quality.is_garbled);
    }
}
