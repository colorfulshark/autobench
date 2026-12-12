"""Freeze a test method and score only complete, comparable official runs."""

import math
import operator
from typing import Literal

from pydantic import Field, FiniteFloat, model_validator

from autobench import history, reports
from autobench.config import Config, Model
from autobench.storage import RUN_ID_PATTERN, Store

COMPARE = {">=": operator.ge, "<=": operator.le, ">": operator.gt, "<": operator.lt}


class Condition(Model):
    copies: int = Field(ge=1)
    metric: reports.ReportMetric = "index"
    test: str | None = Field(default=None, min_length=1, max_length=200)
    aggregation: reports.ScoreAggregation = "mean"
    reference: str | None = None
    op: Literal[">=", "<=", ">", "<"] = ">="
    threshold: FiniteFloat

    @model_validator(mode="after")
    def valid_metric(self):
        if self.metric == "result" and self.test is None:
            raise ValueError("RESULT 只适用于单项")
        return self


class Selection(Model):
    path: str = Field(min_length=1)
    revision: str = Field(pattern=r"^[0-9a-f]{64}$")
    systems: list[str] = Field(min_length=1)
    target: str
    benchmark: str
    initial: str | None = Field(default=None, pattern=RUN_ID_PATTERN)
    software: list[str] = Field(default_factory=list)
    software_revision: str | None = None
    goal: str = Field(min_length=1, max_length=8000)
    context: str = Field(default="", max_length=64000)
    name: str = Field(default="", max_length=128)

    @model_validator(mode="after")
    def selected(self):
        if self.target not in self.systems or not self.goal.strip():
            raise ValueError("请选择优化目标系统并填写优化目标")
        if any(len(set(items)) != len(items) for items in (self.systems, self.software)):
            raise ValueError("系统或软件重复")
        if self.software and not self.software_revision:
            raise ValueError("请重新加载已保存的软件配置")
        return self


class TaskSpec(Selection):
    conditions: list[Condition] = Field(min_length=1, max_length=32)

    @model_validator(mode="after")
    def references(self):
        if any(
            c.reference is not None and c.reference not in self.systems for c in self.conditions
        ):
            raise ValueError("比较基准必须是已选系统")
        return self


def subset(config: Config, systems: list[str], benchmark: str) -> Config:
    machines = []
    for machine in config.machines:
        selected = [s for s in machine.systems if s.enabled and f"{machine.id}/{s.id}" in systems]
        if selected:
            machines.append(machine.model_copy(update={"systems": selected}))
    methods = [b for b in config.benchmarks if b.id == benchmark]
    if not methods or not systems or sum(len(m.systems) for m in machines) != len(systems):
        raise ValueError("所选系统未启用或测试方法不存在")
    return config.model_copy(update={"machines": machines, "benchmarks": methods}, deep=True)


def collect(config: Config, run_id: str, conditions: list[Condition]) -> dict:
    """Snapshot report values, never raw manifests, SSH credentials or run environments."""
    store = Store(config.policy.state_dir)
    try:
        with store.run_lock(run_id):
            status = store.run(run_id)["status"]
            if status not in {"merged", "succeeded", "failed", "cancelled"}:
                raise ValueError("请选择已结束的运行记录")
            original = None if status == "merged" else store.config(run_id)
            jobs = store.jobs(run_id)
            expected = history.group_fingerprints(config, "current")
            actual = history.group_fingerprints(original, "old") if original else {}
            root = store.result_directory(run_id)
            result = {}
            method = config.benchmarks[0]
            for key, _, group in reports.report_groups(original, jobs):
                if not group:
                    continue
                job = group[0][0]
                identity = (job["machine"], job["system"], job["benchmark"])
                system = "/".join(identity[:2])
                if (
                    identity not in expected
                    or any(
                        j["status"] != "succeeded"
                        or j["details"].get("group_fingerprint", actual.get(identity))
                        != expected[identity]
                        for j, _ in group
                    )
                    or len(group) < method.repetitions
                ):
                    continue
                profiles = {}
                for metric in {"index", "result"}:
                    rounds = [reports.read_round(root, path, metric=metric) for _, path in group]
                    for copies in set.intersection(*(set(r) for r in rounds)):
                        rows = [r[copies] for r in rounds]
                        tests = set.intersection(*(set(r["tests"]) for r in rows))
                        if metric == "index" and all(set(r["tests"]) == tests for r in rows):
                            tests.add(None)
                        for test in tests:
                            values = [
                                r["total"] if test is None else r["tests"][test] for r in rows
                            ]
                            if any(v is None or not math.isfinite(v) for v in values):
                                continue
                            signature = sorted(rows[0]["tests"]) if test is None else [test]
                            if len({r["partial"] for r in rows}) != 1:
                                continue
                            profiles[metric, copies, test] = dict(
                                metric=metric,
                                copies=copies,
                                test=test,
                                partial=rows[0]["partial"],
                                scope=signature,
                                samples=values,
                                mean=reports._mean_score(values),
                                median=reports._median_score(values),
                            )
                if all((c.metric, c.copies, c.test) in profiles for c in conditions):
                    result[system] = dict(run_id=run_id, group=key, scores=list(profiles.values()))
            return result
    finally:
        store.close()


def score(data, c):
    return next(
        (
            s
            for s in data.get("scores", [])
            if (s["copies"], s["metric"], s["test"]) == (c.copies, c.metric, c.test)
        ),
        None,
    )


def evaluate(spec: TaskSpec, baseline: dict, current: dict) -> list[dict]:
    rows = []
    for c in spec.conditions:
        initial = score(baseline.get(spec.target, {}), c)
        base = score(baseline.get(c.reference or spec.target, {}), c)
        now = score(current, c)
        if (
            not now
            or not base
            or not initial
            or any(s[k] != now[k] for s in (initial, base) for k in ("partial", "scope"))
        ):
            raise ValueError("正式指标缺失或测试范围不同，无法验收")
        x, b = now[c.aggregation], base[c.aggregation]
        delta = (x - b) / b * 100 if b > 0 else None
        if delta is not None and not math.isfinite(delta):
            delta = None
        value = delta if c.reference else x
        if value is None:
            raise ValueError("比较基准无效，无法计算变化率")
        rows.append(
            dict(
                initial=initial[c.aggregation],
                base=b,
                current=x,
                change=delta,
                samples=len(now["samples"]),
                partial=now["partial"],
                passed=COMPARE[c.op](value, c.threshold),
            )
        )
    return rows
