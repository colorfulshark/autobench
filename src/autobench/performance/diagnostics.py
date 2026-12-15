"""Track SSH analyses by the latest attempt, independent of the rolling memory window."""


def pending(task):
    return list(task.get("pending_diagnostics", {}).values())


def lookup(task, operation_id):
    item = task.get("pending_diagnostics", {}).get(operation_id)
    if not item:
        raise ValueError(
            "未知或已处理的诊断，请用 get_task_context 核对 pending_diagnostics 的最新 operation_id"
        )
    return item


def track(task, op):
    """Use only scrubbed operation data. A linked retry replaces its predecessor."""
    params = op["params"]
    result = op.get("result", {})
    previous = params.get("retry_of")
    successful = op["status"] == "completed"
    warning = op.get("instruction")
    if successful and not previous and not warning:
        return
    if not successful and op["status"] != "unknown" and "exit_code" not in result:
        # A preflight or connection failure did not execute the script.
        return
    items = task.setdefault("pending_diagnostics", {})
    old = items.pop(previous, {}) if previous else {}
    item = dict(
        operation_id=op["id"],
        system=params["system"],
        description=old.get("description")
        or params.get("description", "").strip()[:200]
        or "远程命令",
        attempts=old.get("attempts", 0) + 1,
        status="failed",
    )
    if successful and not warning and not result.get("truncated"):
        item["status"] = "needs_review"
        op["instruction"] = (
            "重试命令已执行。核对负载、字段、单位、采样窗口及数据完整性。"
            "确认原目标完成后用 resolve_diagnostic(verified) 说明核验依据，否则修正后继续重试。"
        )
    else:
        if successful:
            item.update(status="suspect", error=warning or "重试输出被截断，无法确认采集完整")
        else:
            tail = result.get("output", "").strip().splitlines()
            item.update(
                status=op["status"], error=op["error"], detail=tail[-1][:400] if tail else ""
            )
        op["instruction"] = (warning or "") + (
            "该项已列入诊断待办，未核验的数据不可作为证据。先核对现场及错误，修正后在同一系统"
            "调用 ssh_exec，retry_of 填本次 operation_id。若无需继续，用 resolve_diagnostic 说明原因。"
        )
    items[op["id"]] = item.copy()
    op["diagnostic"] = item
    return item


def resolve(task, operation_id, outcome, reason):
    item = lookup(task, operation_id)
    if outcome not in {"verified", "deferred", "abandoned"} or not reason.strip():
        raise ValueError("请填写有效的处理方式及核验依据、延期或放弃原因")
    if outcome == "verified" and item["status"] != "needs_review":
        raise ValueError("须先通过 ssh_exec(retry_of=...) 修正并成功重试，再核验采集结果")
    if outcome == "deferred":
        item["deferred_reason"] = reason.strip()[:1000]
    else:
        del task["pending_diagnostics"][operation_id]
    return dict(**item, outcome=outcome, reason=reason.strip()[:1000])


def check_switch(task, systems, reboot=False):
    """Review work on the same machine before switching away or forcing a reboot."""
    for system in systems:
        for item in pending(task):
            source = item["system"]
            if "deferred_reason" in item or source.partition("/")[0] != system.partition("/")[0]:
                continue
            if source != system or reboot:
                raise ValueError(
                    f"尚未切换或提交作业。{source} 有未处理诊断「{item['description']}」"
                    f"（operation_id={item['operation_id']}）。请先补采并核验，或调用 resolve_diagnostic "
                    "说明延期(deferred)或放弃(abandoned)原因，再继续。用 get_task_context 查看全部待办。"
                )
