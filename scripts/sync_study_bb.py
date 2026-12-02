#!/usr/bin/env python3
"""使用 web-auto 隔离浏览器（CDP http://127.0.0.1:9335）增量刷新 CUHKSZ Blackboard 作业提交、成绩与考试公告。"""

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path.home() / ".local/share/web-auto"))
from web_auto import open_cdp, safe_goto


DEFAULT_OUT_DIR = Path("/Users/xinyangzhai/agents-demo/.work/cuhksz-study")
BB_PORTAL_URL = "https://bb.cuhk.edu.cn/webapps/portal/execute/tabs/tabAction?tab_tab_group_id=_1_1"
CALENDAR_START_MS = 1788220800000  # 2026-09-01T00:00:00Z
CALENDAR_END_MS = 1801439999000    # 2027-01-31T23:59:59Z


def sync_blackboard(endpoint: str, out_dir: Path) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    with open_cdp(endpoint=endpoint, create_page=True) as (_, _, page):
        safe_goto(page, BB_PORTAL_URL, wait_until="domcontentloaded", timeout=60000)
        page.wait_for_timeout(1500)

        logged_in = page.evaluate(
            "() => location.href.includes('bb.cuhk.edu.cn') && !location.href.includes('login')"
        )
        if not logged_in:
            raise RuntimeError("Blackboard 登录态已失效，请在隔离学习浏览器重新登录后再刷新")

        payload = page.evaluate(
            """async ({ calStart, calEnd }) => {
                async function fetchDoc(url) {
                    const res = await fetch(url, { credentials: 'include' });
                    const html = await res.text();
                    return { status: res.status, url: res.url, doc: new DOMParser().parseFromString(html, 'text/html') };
                }

                const portalLinks = Array.from(document.querySelectorAll('a'))
                    .map(a => ({ text: (a.innerText || '').trim(), href: a.href || '' }))
                    .filter(x => x.text && x.href.includes('launcher?type=Course'));

                const seen = new Set();
                const courses = [];
                for (const l of portalLinks) {
                    const m = l.href.match(/[?&]id=([^&]+)/);
                    if (!m || seen.has(m[1])) continue;
                    seen.add(m[1]);
                    const codeM = l.text.match(/^([A-Z]{2,5}\\d{4})/);
                    courses.push({
                        code: codeM ? codeM[1] : l.text.slice(0, 12),
                        cid: m[1],
                        title: l.text,
                        finalUrl: l.href,
                    });
                }

                const calRes = await fetch(
                    `https://bb.cuhk.edu.cn/webapps/calendar/calendarData/selectedCalendarEvents?start=${calStart}&end=${calEnd}&course_id=&mode=personal`,
                    { credentials: 'include' }
                );
                let calEvents = [];
                try { calEvents = await calRes.json(); } catch {}

                const fullCourses = await Promise.all(courses.map(async (c) => {
                    const gradeUrl = `https://bb.cuhk.edu.cn/webapps/bb-mygrades-BBLEARN/myGrades?course_id=${c.cid}&stream_name=mygrades`;
                    const annUrl = `https://bb.cuhk.edu.cn/webapps/blackboard/execute/announcement?method=search&context=course_entry&course_id=${c.cid}&handle=announcements_entry&mode=view`;
                    const [gPage, aPage] = await Promise.all([fetchDoc(gradeUrl), fetchDoc(annUrl)]);

                    const gradeRows = Array.from(gPage.doc.querySelectorAll('#grades_wrapper .graded_item_row, .gradeTableNew .graded_item_row, #grades_wrapper .sortable_item_row')).map(row => {
                        const title = (row.querySelector('.gradable, .cell.gradable')?.textContent || '').replace(/\\s+/g, ' ').trim();
                        const dateInfo = (row.querySelector('.activityType, .lastActivityDate, .timestamp')?.textContent || '').replace(/\\s+/g, ' ').trim();
                        const grade = (row.querySelector('.grade')?.textContent || '').replace(/\\s+/g, ' ').trim();
                        const rowText = (row.textContent || '').replace(/\\s+/g, ' ').trim();
                        const linkHref = row.querySelector('a')?.getAttribute('href') || '';
                        return {
                            title,
                            status: '',
                            dateInfo,
                            grade,
                            linkHref: linkHref ? new URL(linkHref, gPage.url).href : '',
                            rowText,
                        };
                    }).filter(r => r.title);

                    const announcements = Array.from(aPage.doc.querySelectorAll('#announcementList > li, .announcementList > li')).map(li => ({
                        title: (li.querySelector('h3')?.textContent || '').replace(/\\s+/g, ' ').trim(),
                        details: (li.querySelector('.details, .vtbegenerated')?.textContent || '').replace(/\\s+/g, ' ').trim(),
                    })).filter(a => a.title);

                    return { ...c, gradeRows, announcements };
                }));

                return {
                    courses,
                    calendar: { status: calRes.status, events: Array.isArray(calEvents) ? calEvents : [] },
                    fullCourses,
                };
            }""",
            {"calStart": CALENDAR_START_MS, "calEnd": CALENDAR_END_MS},
        )

    bb_struct_path = out_dir / "bb_structure.json"
    existing_struct = json.loads(bb_struct_path.read_text("utf-8")) if bb_struct_path.exists() else {}
    existing_struct["courses"] = payload["courses"]
    existing_struct["calendar"] = payload["calendar"]
    bb_struct_path.write_text(json.dumps(existing_struct, ensure_ascii=False, indent=2), "utf-8")

    bb_full_path = out_dir / "bb_full.json"
    existing_full = json.loads(bb_full_path.read_text("utf-8")) if bb_full_path.exists() else {}
    prev_by_cid = {c.get("cid"): c for c in existing_full.get("courses", []) if isinstance(c, dict)}
    merged_courses = []
    for c in payload["fullCourses"]:
        prev = prev_by_cid.get(c["cid"], {})
        merged = {**prev, **c}
        if not c["gradeRows"] and prev.get("gradeRows"):
            merged["gradeRows"] = prev["gradeRows"]
        if not c["announcements"] and prev.get("announcements"):
            merged["announcements"] = prev["announcements"]
        merged_courses.append(merged)
    existing_full["courses"] = merged_courses
    bb_full_path.write_text(json.dumps(existing_full, ensure_ascii=False, indent=2), "utf-8")

    return {
        "coursesCount": len(payload["courses"]),
        "eventsCount": len(payload["calendar"]["events"]),
        "outDir": str(out_dir),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="同步 CUHKSZ Blackboard 作业与考试公告")
    parser.add_argument("--cdp", default="http://127.0.0.1:9335", help="web-auto 隔离浏览器 CDP 地址")
    parser.add_argument("--out", default=str(DEFAULT_OUT_DIR), help="学业数据输出目录")
    args = parser.parse_args()
    summary = sync_blackboard(args.cdp, Path(args.out))
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    main()
