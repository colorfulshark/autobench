"""Paired, reversible diagnostics on the already verified and locked target."""

import re


def validate_experiment(params):
    for key in (
        "comparison",
        "evidence",
        "hypothesis",
        "expected_effect",
        "inspect_command",
        "write_command",
        "measure_command",
        "original_value",
        "trial_value",
    ):
        value = params.get(key)
        if not isinstance(value, str) or not value.strip() or "\0" in value:
            raise ValueError(f"配置实验请完整填写 {key}")
    for key in ("original_value", "trial_value"):
        value = params[key]
        if len(value.splitlines()) != 1 or value != value.strip():
            raise ValueError(f"{key} 必须是规范化后的单行值")
    if params["original_value"] == params["trial_value"]:
        raise ValueError("实验值与原值相同，无法做对照")
    if "AUTOBENCH_VALUE" not in params["write_command"]:
        raise ValueError("写入和恢复必须共用读取 AUTOBENCH_VALUE 的命令")


# A successful final command can mask a failed write in a plain Bash script.
# This is advisory for ssh_exec. Actual experiments use strict shells and readback.
WRITE_ERROR = re.compile(
    r"(?m)^(?:.*: )?(?:echo|printf): (?:write error|写入错误)|"
    r"^(?:sysctl: (?:setting key|permission denied on key)|tee: /(?:proc|sys)/)"
)


async def run_experiment(params, run):
    original = params["original_value"]
    trial = params["trial_value"]
    inspect = params["inspect_command"]
    write = params["write_command"]
    measure = params["measure_command"]
    result = dict(verified=False, restored=None)
    errors = []

    async def step(key, title, command, *, value=None, expected=None):
        env = {"AUTOBENCH_VALUE": value} if value is not None else {}
        data = result[key] = await run(command, env)
        output = data["output"]
        if data["exit_code"]:
            errors.append(f"{title}失败（退出码 {data['exit_code']}）")
        elif data["truncated"]:
            errors.append(f"{title}输出被截断")
        elif expected is not None and output.removesuffix("\n") != expected:
            errors.append(f"{title}与预期值不符")
        elif key in ("control", "trial") and not output.strip():
            errors.append(f"{title}没有测量数据")
        elif WRITE_ERROR.search(output):
            errors.append(f"{title}输出包含写入错误")
        else:
            return True
        return False

    if (
        await step("before", "原值预检", inspect, expected=original)
        and await step("control", "对照组测量", measure)
        and await step("control_check", "对照组回读", inspect, expected=original)
    ):
        # Even a nonzero write can have changed the setting before failing.
        try:
            if (
                await step("apply", "实验值写入", write, value=trial)
                and await step("after", "实验值回读", inspect, expected=trial)
                and await step("trial", "实验组测量", measure)
            ):
                await step("trial_check", "实验组回读", inspect, expected=trial)
        finally:
            wrote = await step("restore", "恢复原值", write, value=original)
            checked = await step("restore_check", "恢复后回读", inspect, expected=original)
            result["restored"] = wrote and checked

    result["verified"] = not errors and result["restored"] is True
    if errors:
        result["error"] = "、".join(errors) + "。本组实验无效。"
        if result["restored"] is False:
            result["error"] += "未确认恢复原值，继续前先核对并恢复现场。"
    return result
