"""Task-local views over the append-only memory journal, including legacy notes."""

import json
from collections import Counter
from typing import Literal, get_args

Category = Literal[
    "环境事实", "分析发现", "失败经验", "当前进度", "剖析证据", "待验证假设", "实验结论"
]
Status = Literal["pending", "confirmed", "refuted"]
HYPOTHESIS = "待验证假设"
# The goal, context and guidance have dedicated fields in the task prompt.
CORE = {"目标与约束", "补充资料", "人工指导"}
LIMITS = {"剖析证据": 3, "分析发现": 3, "实验结论": 2, "环境事实": 2}


def failure_key(note):
    text = note["text"]
    if isinstance(text, dict):
        # Group equal summaries, not all failures with the same exit code.
        text = {k: v for k, v in text.items() if k not in {"operation_id", "attempts"}}
    return note.get("system"), note.get("hypothesis_id"), json.dumps(text, sort_keys=True)


def bucket(note):
    category = note["category"]
    if category == "环境事实":
        return category, note.get("system")
    if category == HYPOTHESIS:
        return category, note["status"]
    if category == "配置实验" and isinstance(note["text"], dict):
        return category, note["text"].get("verified")
    return category, None


class Memory:
    def __init__(self, records):
        self.history = records
        self.current = {}
        for row in records:
            note = row["body"]
            key = note.setdefault("memory_id", row["seq"])
            if isinstance(note["text"], dict) and note["text"].get("system"):
                note.setdefault("system", note["text"]["system"])
            if note["category"] == HYPOTHESIS:
                note.setdefault("status", "pending")
            previous = self.current.pop(key, None)
            if previous:
                previous["body"]["superseded_by"] = row["seq"]
            self.current[key] = row
        for row in self.current.values():
            note = row["body"]
            if note.get("hypothesis_id") in self.current:
                note["hypothesis_status"] = self.current[note["hypothesis_id"]]["body"]["status"]

    def hypothesis(self, key):
        row = self.current.get(key)
        if not row or row["body"]["category"] != HYPOTHESIS:
            raise ValueError("请使用本任务假设的 memory_id")
        return row["body"]

    def prepare(
        self, category, text, *, system=None, supersedes=None, status=None, hypothesis_id=None
    ):
        if category not in get_args(Category) or not text.strip():
            raise ValueError("请填写有效的记忆分类及内容")
        note = dict(category=category, text=text.strip()[:4000])
        if supersedes is not None:
            previous = next(
                (r["body"] for r in self.current.values() if r["seq"] == supersedes), None
            )
            if (
                not previous
                or previous["category"] != category
                or not isinstance(previous["text"], str)
            ):
                raise ValueError("只能更新本任务同分类的最新文本记忆，请用 read_memory 核对 seq")
            if system and system != previous.get("system"):
                raise ValueError("更新记忆不能更换系统")
            system = previous.get("system")
            if hypothesis_id is None:
                hypothesis_id = previous.get("hypothesis_id")
            if status is None:
                status = previous.get("status")
            note.update(memory_id=previous["memory_id"], supersedes=supersedes)
        if system:
            note["system"] = system
        if category == HYPOTHESIS:
            if hypothesis_id is not None or (status is not None and status not in get_args(Status)):
                raise ValueError("请使用有效的假设状态，更新假设请传 supersedes")
            if supersedes is None and status not in (None, "pending"):
                raise ValueError("新假设应先记为 pending，验证后再更新")
            note["status"] = status or "pending"
        elif status is not None:
            raise ValueError("只有假设可设置状态")
        elif hypothesis_id is not None:
            self.hypothesis(hypothesis_id)
            note["hypothesis_id"] = hypothesis_id
        return note

    def search(
        self,
        *,
        after=0,
        category=None,
        keyword=None,
        system=None,
        status=None,
        hypothesis_id=None,
        include_history=False,
        view=None,
    ):
        if after < 0:
            raise ValueError("记忆序号不能为负数")
        if hypothesis_id is not None:
            self.hypothesis(hypothesis_id)
        if view == "focus":
            rows = self.focus()
        elif view == "grouped":
            rows = self.grouped()
        else:
            rows = self.history if include_history else self.current.values()
        for row in rows:
            note = row["body"]
            if row["seq"] <= after:
                continue
            if category and category != note["category"]:
                continue
            if system and system != note.get("system"):
                continue
            if status and status != note.get("status"):
                continue
            if hypothesis_id is not None and hypothesis_id not in (
                note["memory_id"],
                note.get("hypothesis_id"),
            ):
                continue
            if keyword:
                value = note["text"]
                content = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
                if keyword.casefold() not in content.casefold():
                    continue
            yield row

    def grouped(self):
        """Fold equal failure messages for presentation only, retaining the latest example."""
        failures = {}
        rows = []
        for row in reversed(self.current.values()):
            note = row["body"]
            if note["category"] == "失败经验":
                key = failure_key(note)
                if key in failures:
                    failures[key]["occurrences"] += 1
                    continue
                failures[key] = dict(note, occurrences=1)
                row = dict(row, body=failures[key])
            rows.append(row)
        return rows[::-1]

    def focus(self):
        """Select independently per category so errors cannot evict evidence."""
        counts = Counter()
        selected = []
        failures = []
        for row in reversed(self.grouped()):
            note = row["body"]
            category = note["category"]
            if category in CORE:
                continue
            if category == "失败经验":
                failures.append(row)
                continue
            group = bucket(note)
            limit = 3 if group == (HYPOTHESIS, "pending") else LIMITS.get(category, 1)
            if counts[group] < limit:
                selected.append(row)
                counts[group] += 1
        # Keep the latest failure and the most frequent other summary.
        if failures:
            selected.append(failures[0])
        if len(failures) > 1:
            selected.append(max(failures[1:], key=lambda r: r["body"]["occurrences"]))
        return sorted(selected, key=lambda r: r["seq"])

    def summary(self):
        # Extract the latest recorded statements, without inferring conclusions.
        summary = {}
        hypotheses = Counter()
        failures = 0
        for row in self.current.values():
            note = row["body"]
            category = note["category"]
            if category in {"当前进度", "分析发现", "剖析证据", "实验结论"} and isinstance(
                note["text"], str
            ):
                excerpt = dict(
                    seq=row["seq"], iteration=row["iteration"], excerpt=note["text"][:180]
                )
                for field in ("system", "hypothesis_id", "hypothesis_status"):
                    if field in note:
                        excerpt[field] = note[field]
                summary[category] = excerpt
            elif category == HYPOTHESIS:
                hypotheses[note["status"]] += 1
            elif category == "失败经验":
                failures += 1
        return {**summary, "假设状态": dict(hypotheses), "失败记录数": failures}

    def recovery(self):
        notes = [
            dict(row["body"], seq=row["seq"], iteration=row["iteration"]) for row in self.focus()
        ]
        return dict(memory=notes, memory_summary=self.summary())
