"""Opt-in real browser acceptance; remote operations use the scheduler's simulated world."""

import asyncio
import json
import os
import re
import socket
import threading
import time
import zipfile
from contextlib import closing
from pathlib import Path, PurePosixPath
from types import SimpleNamespace

import pytest
import uvicorn
import yaml
from conftest import REMOVED_OUTPUTS
from test_scheduler import FakeRemote, World

from autobench.web import create_app

pytestmark = [
    pytest.mark.browser,
    pytest.mark.skipif(
        os.getenv("AUTOBENCH_BROWSER_TESTS") != "1",
        reason="set AUTOBENCH_BROWSER_TESTS=1 for Chromium acceptance",
    ),
]


@pytest.fixture
def browser_page():
    playwright = pytest.importorskip("playwright.sync_api")
    with playwright.sync_playwright() as runtime:
        engine = os.getenv("AUTOBENCH_BROWSER_ENGINE", "chromium")
        executable = os.getenv("AUTOBENCH_BROWSER_EXECUTABLE")
        if engine == "chromium" and not executable:
            executable = os.getenv("AUTOBENCH_CHROMIUM_EXECUTABLE")
        browser = getattr(runtime, engine).launch(executable_path=executable)
        page = browser.new_page(viewport={"width": 1440, "height": 1000})
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("dialog", lambda dialog: dialog.accept())
        yield page
        browser.close()
        assert not errors, errors


@pytest.fixture
def ui_server(tmp_path, config, monkeypatch):
    config.machines[0].id = "server01"
    world = World(config)
    original_status = FakeRemote.status
    original_download = FakeRemote.download

    async def slow_status(self, job_id, directory):
        if world.jobs.get(job_id, {}).get("phase") == "active":
            await asyncio.sleep(0.02)
            return {"phase": "active", "state": {"status": "running"}}
        return await original_status(self, job_id, directory)

    async def download(self, directory, inventory, destination):
        await original_download(self, directory, inventory, destination)
        if PurePosixPath(directory).parent.name == "builds":
            (destination / "build.stdout").write_text("fixture build finished\n")
            (destination / "build-environment.json").write_text('{"COMMON":"yes"}')
            return
        (destination / "run.stdout").write_text("fixture benchmark finished\n")
        (destination / "run-environment.json").write_text('{"COMMON":"yes","ROUND":"1"}')
        (destination / "report.html").write_text("<html>fixture report</html>")

    monkeypatch.setattr(FakeRemote, "status", slow_status)
    monkeypatch.setattr(FakeRemote, "download", download)
    monkeypatch.setattr("autobench.scheduler.RemoteClient", world.factory)
    monkeypatch.setattr(
        "autobench.services.SSHClient",
        lambda ssh, policy: world.factory(config.machines[0], None, policy),
    )
    existing = tmp_path / "existing.yaml"
    existing.write_text(
        "# keep original comment\n" + yaml.safe_dump(config.model_dump(mode="json"))
    )
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    server = uvicorn.Server(
        uvicorn.Config(
            create_app(base_dir=tmp_path, state_dir=config.policy.state_dir),
            log_level="error",
            access_log=False,
        )
    )
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 5
    while not server.started and thread.is_alive() and time.monotonic() < deadline:
        time.sleep(0.01)
    assert server.started
    yield SimpleNamespace(
        url=f"http://127.0.0.1:{sock.getsockname()[1]}",
        root=tmp_path,
        config=config,
        existing=existing,
        world=world,
    )
    server.should_exit = True
    thread.join(5)
    sock.close()
    assert not thread.is_alive()


def fill_startup_destination(page, path):
    page.locator("#startup-directory").fill(str(path.parent))
    page.locator("#startup-filename").fill(path.name)


def complete_startup(page, path=None):
    if path is not None:
        fill_startup_destination(page, path)
    page.locator("#startup-save").click()
    page.locator("#page-config").wait_for()


def ready(page, server, startup_path=None):
    page.goto(server.url)
    complete_startup(page, startup_path)


@pytest.mark.parametrize(("width", "text_size"), [(1440, 100), (320, 100), (768, 200)])
def test_build_deploy_editor_and_reload(
    browser_page, ui_server, monkeypatch, width, text_size, target_home
):
    page, server = browser_page, ui_server
    source = server.root / "source with spaces"
    source.mkdir()

    async def deploy_with_lock(self, root, boot_id, deploy):
        assert self.system.id == "os2"
        assert server.world.current[self.machine.id].id == "os2"
        assert (source / "artifact").is_file()
        await deploy(self)

    monkeypatch.setattr(FakeRemote, "deploy_with_lock", deploy_with_lock, raising=False)
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server, server.existing)
    page.evaluate(f"document.documentElement.style.fontSize = '{text_size}%'")
    history_tab = page.get_by_role("tab", name="运行记录")
    history_tab.click()
    history_tab.press("ArrowRight")
    build_tab = page.get_by_role("tab", name="构建部署")
    assert build_tab.get_attribute("aria-selected") == "true"
    assert build_tab.evaluate("el => document.activeElement === el")

    page.get_by_role("button", name="添加软件").click()
    editor = page.get_by_role("dialog", name="添加软件")
    assert not editor.get_by_label("配置模板").is_visible()
    editor.get_by_label("软件名称").fill("glibc")
    editor.get_by_label("目标机器和系统").select_option(label="server01 / os2")
    editor.get_by_label("源码目录").fill(str(source))
    build = "printf 'fixture command output\\n' > artifact\ncat artifact"
    deploy = (
        'echo "deployed on $AUTOBENCH_TARGET_MACHINE"\necho "$AUTOBENCH_TARGET_SYSTEM" > deployed'
    )
    assert "在目标测试系统" in editor.locator("#deploy-script-help").inner_text()
    editor.get_by_label("构建命令", exact=True).fill(build)
    editor.get_by_label("部署命令", exact=True).fill(deploy)
    editor.get_by_role("checkbox", name="EFI 启动项不匹配时自动重启并切换至目标系统").check()
    assert editor.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        page.screenshot(
            path=Path(output) / f"build-editor-{width}-{text_size}.png", animations="disabled"
        )
    editor.get_by_role("button", name="保存软件").click()
    if width == 1440:
        picker = page.get_by_role("combobox", name="软件", exact=True).bounding_box()
        edit = page.get_by_role("button", name="编辑软件").bounding_box()
        assert abs(picker["y"] + picker["height"] - edit["y"] - edit["height"]) <= 1
    page.get_by_role("button", name="仅构建").click()
    build_only = page.get_by_role("dialog", name="仅构建")
    assert build_only.locator("#build-confirm-description").inner_text() == (
        f"glibc 的构建命令将在 AutoBench 主机的源码目录 {source} 执行。"
    )
    build_only.get_by_role("button", name="取消").click()
    page.get_by_role("button", name="仅部署").click()
    deploy_only = page.get_by_role("dialog", name="仅部署")
    assert "部署命令将在目标测试系统" in deploy_only.inner_text()
    assert "AutoBench 主机" not in deploy_only.inner_text()
    deploy_only.get_by_role("button", name="取消").click()
    page.get_by_role("button", name="构建并部署").click()
    confirmation = page.get_by_role("dialog", name="构建并部署")
    description = confirmation.locator("#build-confirm-description")
    assert f"在 AutoBench 主机的源码目录 {source} 执行" in description.inner_text()
    assert "部署目标为 server01 / os2" in description.inner_text()
    assert "部署命令将在目标测试系统" in description.inner_text()
    assert "部署前只核对 EFI 启动项" in description.inner_text()
    assert "将重启目标机器，使用目标 EFI 的默认 GRUB 启动项" in description.inner_text()
    if width == 1440 and (output := os.getenv("AUTOBENCH_UI_SCREENSHOTS")):
        page.screenshot(path=Path(output) / "build-confirm-local.png", animations="disabled")
    confirmation.get_by_role("button", name="开始执行").click()
    page.locator("#build-operation-status").get_by_text("已完成", exact=False).wait_for()
    assert (target_home / "deployed").read_text() == "os2\n"
    assert not (source / "deployed").exists()
    assert server.world.events == [("server01", "switch")]
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    page.reload()
    page.get_by_role("button", name="编辑软件").click()
    editor = page.get_by_role("dialog", name="编辑软件")
    assert editor.get_by_label("构建命令", exact=True).input_value() == build
    assert editor.get_by_label("部署命令", exact=True).input_value() == deploy
    editor.get_by_role("button", name="取消").click()
    page.get_by_text("部署输出", exact=True).click()
    page.get_by_label("部署输出", exact=True).get_by_text("deployed on server01").wait_for()
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        page.evaluate("window.scrollTo(0, 0)")
        page.screenshot(
            path=Path(output) / f"build-deploy-{width}.png", animations="disabled", full_page=True
        )


@pytest.mark.parametrize(("width", "text_size"), [(1440, 100), (320, 100), (768, 200)])
def test_cancel_running_build(browser_page, ui_server, width, text_size):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server, server.existing)
    page.evaluate(f"document.documentElement.style.fontSize = '{text_size}%'")
    page.get_by_role("tab", name="构建部署").click()
    page.get_by_role("button", name="添加软件").click()
    editor = page.get_by_role("dialog", name="添加软件")
    editor.get_by_label("软件名称").fill("demo")
    editor.get_by_label("源码目录").fill(str(server.root))
    editor.get_by_label("构建命令", exact=True).fill("echo running; sleep 30")
    editor.get_by_role("button", name="保存软件").click()
    build = page.get_by_role("button", name="仅构建")
    build.click()
    page.get_by_role("button", name="开始执行").click()
    expect(page.locator("#build-output")).to_contain_text("running")
    page.locator("#build-refresh").click()
    cancel = page.get_by_role("button", name="取消任务")
    cancel.click()
    dialog = page.get_by_role("dialog", name="取消任务")
    expect(dialog).to_contain_text("demo")
    expect(dialog.get_by_role("button", name="继续执行")).to_be_focused()
    assert dialog.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    page.keyboard.press("Escape")
    expect(cancel).to_be_focused()
    expect(build).to_be_disabled()
    cancel.press("Enter")
    dialog.get_by_role("button", name="确认取消").click()
    expect(page.locator("#build-operation-status")).to_contain_text("已取消")
    expect(cancel).to_be_hidden()
    expect(build).to_be_enabled()
    page.reload()
    expect(page.locator("#build-operation-status")).to_contain_text("已取消")
    expect(page.locator("#build-output")).to_contain_text("running")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize(("width", "text_size"), [(1440, 100), (320, 100), (768, 200)])
def test_build_source_directory_picker_browses_autobench_host(
    browser_page, ui_server, monkeypatch, width, text_size
):
    page, server = browser_page, ui_server
    directory = server.root / "Linux sources"
    directory.mkdir()

    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server, server.existing)
    page.evaluate(f"document.documentElement.style.fontSize = '{text_size}%'")

    def unexpected_ssh(*args):
        pytest.fail("Opening the local source picker must not connect to a test machine")

    monkeypatch.setattr("autobench.scheduler.RemoteClient", unexpected_ssh)
    page.get_by_role("tab", name="构建部署").click()
    page.get_by_role("button", name="添加软件").click()
    editor = page.get_by_role("dialog", name="添加软件")
    browse = editor.get_by_role("button", name="选择目录…", exact=True)
    editor.get_by_label("软件名称").fill("Linux")
    target = editor.get_by_label("目标机器和系统")
    assert target.input_value() == ""
    with page.expect_request("**/api/files?*"):
        browse.click()
    picker = page.get_by_role("dialog", name="选择源码目录", exact=True)
    picker.get_by_text("这里浏览的是运行 AutoBench Web 的服务器文件。", exact=True).wait_for()
    source = picker.get_by_role("button", name="Linux sources 目录")
    source.wait_for()
    if width == 1440 and (output := os.getenv("AUTOBENCH_UI_SCREENSHOTS")):
        page.screenshot(path=Path(output) / "build-source-picker-local.png", animations="disabled")
    source.click()
    picker.get_by_role("button", name="选择目录", exact=True).click()
    assert editor.get_by_label("源码目录", exact=True).input_value() == str(directory)
    assert browse.evaluate("element => document.activeElement === element")

    target.select_option(label="server01 / os2")
    browse.click()
    picker.get_by_role("button", name="取消", exact=True).click()
    assert editor.get_by_label("源码目录", exact=True).input_value() == str(directory)
    editor.get_by_label("构建命令", exact=True).fill("make")
    editor.get_by_role("button", name="保存软件").click()
    page.get_by_role("tabpanel", name="构建部署").get_by_text(str(directory), exact=True).wait_for()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert not server.world.events


def history_row(page, run_id):
    action = page.locator(f'[data-history-control="open"][data-run="{run_id}"]')
    return page.get_by_role("row").filter(has=action)


def track_navigation_motion(page):
    page.add_init_script("""(() => {
        Object.defineProperty(document, 'startViewTransition', { value: undefined });
        window.navigationMotion = [];
        document.addEventListener('animationstart', ({ target, animationName }) => {
            if (animationName !== 'ui-navigation-enter') return;
            const effect = target.getAnimations().find(a => a.animationName === animationName)
                ?.effect;
            if (!effect) return;
            const [x, y = 0] = effect.getKeyframes()[0].translate.match(/-?[0-9.]+/g).map(Number);
            window.navigationMotion.push([
                target.id || target.className,
                target.dataset.navigationMotion,
                effect.getTiming().duration,
                [x, y],
            ]);
        });
    })();""")


def artifact_folder(page, path):
    return page.locator(f'.artifact-folder[data-keep="folder-{path}"]')


def open_artifact_folder(page, path):
    parts = PurePosixPath(path).parts
    for depth in range(1, len(parts) + 1):
        folder = artifact_folder(page, "/".join(parts[:depth]))
        folder.wait_for()
        if folder.get_attribute("open") is None:
            folder.locator(":scope > summary").click()


@pytest.mark.parametrize(("width", "text_zoom"), [(1440, 100), (390, 100), (320, 200)])
def test_theme_switch_follows_system_and_remembers_choice(browser_page, ui_server, width, text_zoom):
    from playwright.sync_api import expect

    page = browser_page
    page.set_viewport_size({"width": width, "height": 900})
    page.emulate_media(color_scheme="dark", reduced_motion="reduce")
    if text_zoom == 200:
        def zoom(route):
            response = route.fetch()
            route.fulfill(response=response, body=response.text() + "\nhtml { font-size: 200%; }")

        page.route("**/static/style.css", zoom)
    page.goto(ui_server.url)
    toggle = page.get_by_role("dialog", name="选择配置文件").get_by_role("switch", name="深色模式")
    root = page.locator("html")
    expect(toggle).to_be_checked()
    expect(root).to_have_css("color-scheme", "dark")
    page.emulate_media(color_scheme="light")
    expect(toggle).not_to_be_checked()
    toggle.press("Space")
    expect(root).to_have_css("color-scheme", "dark")
    expect(toggle).to_be_focused()

    complete_startup(page)
    toggle = page.get_by_role("banner").get_by_role("switch", name="深色模式")
    expect(toggle).to_be_checked()
    host = page.locator("#input-machines-0-ssh-host")
    expect(page.get_by_role("banner")).to_have_css("background-color", "rgb(24, 24, 24)")
    expect(host).to_have_css("background-color", "rgb(49, 49, 49)")
    expect(page.locator("#primary-action")).to_have_css("background-color", "rgb(0, 120, 212)")
    host.fill("draft.example")
    toggle.uncheck()
    expect(host).to_have_value("draft.example")
    expect(root).to_have_css("color-scheme", "light")
    page.get_by_role("tab", name="运行记录").click()
    toggle.check()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.reload()
    expect(page.get_by_role("tab", name="运行记录")).to_have_attribute("aria-selected", "true")
    expect(toggle).to_be_checked()
    expect(root).to_have_css("color-scheme", "dark")


@pytest.mark.parametrize("width", [1440, 390])
def test_startup_blocks_workbench_until_new_config_is_saved(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 750})
    page.goto(server.url)
    dialog = page.get_by_role("dialog", name="选择配置文件")
    directory = page.get_by_label("保存目录", exact=True)
    filename = page.get_by_label("配置文件名", exact=True)
    folder = server.root / "new configs"
    folder.mkdir()
    target = folder / "new-benchmark.yaml"
    page.wait_for_function(
        "path => document.activeElement.id === 'startup-directory' && "
        "document.activeElement.value === path",
        arg=str(server.root),
    )
    assert filename.input_value() == "autobench.yaml"
    dialog.evaluate("el => Promise.all(el.getAnimations().map(animation => animation.finished))")
    box = dialog.bounding_box()
    assert box["x"] + box["width"] / 2 == pytest.approx(width / 2, abs=1)
    assert box["y"] + box["height"] / 2 == pytest.approx(750 / 2, abs=1)
    for _ in range(5):
        page.keyboard.press("Tab")
        assert not page.evaluate("document.activeElement.closest('#app-shell') !== null")
    page.keyboard.press("Escape")
    page.mouse.click(4, 4)
    assert dialog.is_visible()
    assert page.locator("#page-config").is_hidden()
    assert page.locator("#page-runs").is_hidden()
    assert not target.exists()

    page.reload()
    page.get_by_role("button", name="选择目录…", exact=True).click()
    page.get_by_role("dialog", name="选择配置保存目录").wait_for()
    page.get_by_role("button", name="new configs 目录", exact=True).click()
    page.locator("#file-confirm").click()
    assert directory.input_value() == str(folder)
    assert filename.input_value() == "autobench.yaml"
    filename.fill(target.name)
    pending = []
    page.route("**/api/config/save", lambda route: pending.append(route))
    with page.expect_request("**/api/config/save") as request:
        page.locator("#startup-save").click()
    assert request.value.post_data_json["path"] == str(target)
    assert request.value.post_data_json["revision"] is None
    assert page.locator("#startup-save").is_disabled()
    assert page.locator("#startup-browse").is_disabled()
    assert directory.is_disabled()
    assert filename.is_disabled()
    page.locator("#startup-form").evaluate("form => form.requestSubmit()")
    assert len(pending) == 1
    assert dialog.is_visible()
    assert page.locator("#page-config").is_hidden()
    assert not target.exists()
    pending[0].continue_()
    assert_current_page(page, "config")
    assert not page.locator("#startup-dialog").evaluate("el => el.open")
    dialog.wait_for(state="hidden")
    assert page.locator("#save-state").text_content() == "已保存"
    assert page.locator(".wizard-step[aria-current=step]").text_content() == "1连接机器"
    assert yaml.safe_load(target.read_text())["machines"][0]["id"] == "server01"


def test_startup_saves_existing_text_in_selected_directory(browser_page, ui_server):
    page, server = browser_page, ui_server
    original = server.existing.read_bytes().replace(b"\n", b"\r\n")
    server.existing.write_bytes(original)
    page.goto(server.url)
    page.locator("#startup-browse").click()
    page.keyboard.press("Escape")
    page.locator("#file-dialog").wait_for(state="hidden")
    assert page.locator("#startup-dialog").is_visible()
    page.locator("#startup-browse").click()
    assert page.get_by_role("button", name="existing.yaml 文件", exact=True).is_disabled()
    page.locator("#file-confirm").click()
    assert page.locator("#startup-directory").input_value() == str(server.root)
    page.locator("#startup-filename").fill(server.existing.name)
    with page.expect_request("**/api/config/save") as request:
        complete_startup(page)
    assert request.value.post_data_json["text"].encode() == original
    assert request.value.post_data_json["revision"]
    assert server.existing.read_bytes() == original
    assert page.locator("#file-location").text_content() == str(server.existing)


def test_startup_opens_existing_yaml_from_file_picker(browser_page, ui_server):
    page, server = browser_page, ui_server
    original = server.existing.read_bytes()
    page.goto(server.url)
    page.locator("#startup-open").click()
    page.get_by_role("button", name="existing.yaml 文件", exact=True).click()
    with page.expect_request("**/api/config/save") as save:
        page.locator("#file-confirm").click()
    assert save.value.post_data_json["path"] == str(server.existing)
    assert save.value.post_data_json["revision"]
    assert_current_page(page, "config")
    assert page.locator("#file-location").text_content() == str(server.existing)
    assert server.existing.read_bytes() == original


def test_startup_save_errors_keep_config_locked_and_allow_retry(browser_page, ui_server):
    page, server = browser_page, ui_server
    broken = server.root / "broken.yaml"
    broken.write_text("machines: [\n")
    page.goto(server.url)
    directory = page.locator("#startup-directory")
    filename = page.locator("#startup-filename")
    confirm = page.locator("#startup-save")
    alert = page.locator("#startup-error")

    filename.fill("missing/config.yaml")
    confirm.click()
    alert.wait_for()
    assert "路径填写在保存目录中" in alert.inner_text()
    fill_startup_destination(page, broken)
    confirm.click()
    alert.wait_for()
    assert "YAML 格式错误" in alert.inner_text()
    assert broken.read_text() == "machines: [\n"
    fill_startup_destination(page, server.root / "missing" / "config.yaml")
    confirm.click()
    alert.wait_for()
    assert directory.input_value() == str(server.root / "missing")
    assert filename.input_value() == "config.yaml"
    assert page.locator("#page-config").is_hidden()

    changed = server.existing.read_bytes() + b"# external change\n"

    def change_before_save(route):
        server.existing.write_bytes(changed)
        route.continue_()

    page.route("**/api/config/save", change_before_save)
    fill_startup_destination(page, server.existing)
    confirm.click()
    alert.wait_for()
    assert "外部修改" in alert.inner_text()
    assert server.existing.read_bytes() == changed
    assert page.locator("#startup-dialog").is_visible()
    assert page.locator("#page-config").is_hidden()
    page.unroute("**/api/config/save")
    complete_startup(page)
    assert server.existing.read_bytes() == changed


def test_startup_requires_confirmation_in_new_tab_with_copied_session(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server, startup_path=server.existing)
    page.locator("#tab-runs").click()
    with page.expect_popup() as popup_event:
        page.evaluate("window.open(location.href)")
    popup = popup_event.value
    try:
        popup.locator("#startup-dialog").wait_for()
        assert popup.evaluate("sessionStorage.getItem('autobench-page')") == "runs"
        popup.wait_for_function(
            "name => document.querySelector('#startup-filename').value === name",
            arg=server.existing.name,
        )
        assert popup.locator("#startup-directory").input_value() == str(server.root)
        assert popup.locator("#page-config").is_hidden()
        assert popup.locator("#page-runs").is_hidden()
        complete_startup(popup)
        assert_current_page(popup, "config")
        assert_current_page(page, "runs")
    finally:
        popup.close()


def load_existing(page, server):
    page.locator("#file-menu summary").click()
    page.locator("#open-config").click()
    page.wait_for_function(
        "() => document.querySelector('#file-list').getAttribute('aria-busy') === 'false'"
    )
    page.locator("#file-path").fill(str(server.root))
    with page.expect_response("**/api/files?*"):
        page.locator("#file-go").click()
    page.wait_for_function(
        "() => document.querySelector('#file-list').getAttribute('aria-busy') === 'false'"
    )
    page.get_by_role("button", name="existing.yaml 文件", exact=True).click()
    page.locator("#file-confirm").click()
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")


@pytest.mark.parametrize("editing", ["selected", "typed-and-blurred"])
def test_initial_directory_response_preserves_path_editing(browser_page, ui_server, editing):
    page, server = browser_page, ui_server
    ready(page, server)
    destination = server.root / "configs"
    destination.mkdir()
    (destination / "existing.yaml").write_text(server.existing.read_text())
    pending = []
    page.route("**/api/files?*", lambda route: pending.append(route))
    page.locator("#file-menu summary").click()
    with page.expect_request("**/api/files?*"):
        page.locator("#open-config").click()
    path = page.locator("#file-path")
    if editing == "selected":
        # A fill selects the input before inserting text in a separate browser call.
        path.focus()
        path.evaluate("el => el.select()")
    else:
        path.fill(str(destination))
        path.press("Tab")
    pending[0].continue_()
    page.wait_for_function(
        "() => document.querySelector('#file-list').getAttribute('aria-busy') === 'false'"
    )
    if editing == "selected":
        page.keyboard.insert_text(str(destination))
    assert path.input_value() == str(destination)
    with page.expect_request("**/api/files?*"):
        page.locator("#file-go").click()
    pending[1].continue_()
    page.wait_for_function(
        "path => document.querySelector('#file-path').value === path && "
        "document.querySelector('#file-list').getAttribute('aria-busy') === 'false'",
        arg=str(destination),
    )
    page.get_by_role("button", name="existing.yaml 文件", exact=True).click()
    page.locator("#file-confirm").click()
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")


@pytest.mark.parametrize("stale_error", [False, True])
def test_file_navigation_blocks_old_entries_and_ignores_stale_responses(
    browser_page, ui_server, stale_error
):
    page, server = browser_page, ui_server
    ready(page, server)
    pending = []
    page.route("**/api/files?*", lambda route: pending.append(route))
    page.locator("#file-menu summary").click()
    with page.expect_request("**/api/files?*"):
        page.locator("#open-config").click()
    pending[0].continue_()
    entry = page.get_by_role("button", name="existing.yaml 文件", exact=True)
    entry.wait_for()
    entry.click()
    assert page.locator("#file-confirm").is_enabled()

    with page.expect_request("**/api/files?*"):
        page.locator("#file-go").click()
    assert page.locator("#file-list").get_attribute("aria-busy") == "true"
    assert page.locator("#file-confirm").is_disabled()
    assert page.locator(".file-entry").count() == 0
    page.locator("#file-hidden").check()
    assert page.locator(".file-entry").count() == 0

    # A newer navigation completes before the previous directory response.
    with page.expect_request("**/api/files?*"):
        page.locator("#file-go").click()
    pending[2].continue_()
    entry.click()
    assert page.locator("#file-selected").text_content() == str(server.existing)
    with page.expect_response("**/api/files?*") as response:
        if stale_error:
            pending[1].fulfill(status=404, json={"detail": "outdated directory"})
        else:
            pending[1].continue_()
    response.value.finished()
    page.evaluate(
        "() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
    )
    assert len(pending) == 3
    assert page.locator("#file-selected").text_content() == str(server.existing)
    assert page.locator("#file-list").get_attribute("aria-busy") == "false"
    assert page.locator("#file-confirm").is_enabled()
    page.locator("#file-confirm").click()
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")


def reveal_file_menu(page):
    menu = page.locator("#file-menu")
    if not menu.evaluate("e => e.open"):
        menu.locator("summary").click()


def set_editor_mode(page, mode, *, succeeds=True):
    toggle = page.locator("#mode-toggle")
    checked = str(mode == "yaml").lower()
    if toggle.get_attribute("aria-checked") != checked:
        reveal_file_menu(page)
        toggle.click()
    if not succeeds:
        page.wait_for_function("() => !document.querySelector('#mode-toggle').hasAttribute('aria-busy')")
        assert toggle.get_attribute("aria-checked") != checked
        assert page.locator('#notice[data-tone="error"]').is_visible()
        return
    page.wait_for_function(
        "checked => document.querySelector('#mode-toggle').getAttribute('aria-checked') === checked",
        arg=checked,
    )


def save_draft(page):
    reveal_file_menu(page)
    page.locator("#secondary-action").click()


def reveal_steps(page):
    picker = page.locator("#step-picker")
    if picker.is_visible() and picker.get_attribute("aria-expanded") == "false":
        picker.click()


def click_primary(page):
    reveal_steps(page)
    page.locator("#primary-action").click()


def open_step(page, name):
    reveal_steps(page)
    page.locator("#wizard-steps").get_by_role("button", name=name).click()


def open_system(page, name):
    open_step(page, "选择系统")
    page.locator(".systems-board").get_by_role("button", name=name, exact=True).click()


def boot_control_bounds(page):
    return page.locator(
        ".system-editor input, .system-editor select, .system-editor textarea, .boot-entry-identify"
    ).evaluate_all("""items => items.filter(el => el.getClientRects().length).map(el => {
        const box = el.getBoundingClientRect();
        return {x: box.x + scrollX, y: box.y + scrollY, width: box.width, height: box.height};
    })""")


def fill_connection(page, server):
    page.locator("#input-machines-0-ssh-host").fill("localhost")
    page.locator("#input-machines-0-ssh-username").fill("bench")
    page.locator("#input-machines-0-ssh-password").fill("browser-secret")
    page.locator("#input-machines-0-ssh-known_hosts").fill(str(server.root / "known_hosts"))


@pytest.mark.parametrize("width", [1440, 390])
@pytest.mark.parametrize("tone,duration", [("success", 3000), ("warning", 5000), ("error", 5000)])
@pytest.mark.parametrize("reduced_motion", ["no-preference", "reduce"])
def test_notices_auto_dismiss(browser_page, ui_server, width, tone, duration, reduced_motion):
    page = browser_page
    page.set_viewport_size({"width": width, "height": 900})
    page.emulate_media(reduced_motion=reduced_motion)
    ready(page, ui_server)
    page.clock.install(time=0)
    page.clock.pause_at(1000)
    notice = page.locator("#notice")
    assert notice.is_hidden()
    original_height = page.locator("main").evaluate("el => el.getBoundingClientRect().height")
    original_position = page.locator(".project-bar").bounding_box()
    page.evaluate(
        """async tone => {
            const { show } = await import('/static/state.js');
            show('操作提示', tone);
        }""",
        tone,
    )
    assert notice.is_visible()
    assert notice.text_content() == "操作提示"
    assert notice.get_attribute("data-tone") == tone
    assert notice.get_attribute("role") == "status"
    assert notice.get_attribute("aria-live") == "polite"
    assert notice.evaluate("el => getComputedStyle(el).position") == "fixed"
    assert page.locator(".project-bar").bounding_box() == original_position
    assert (
        page.locator("main").evaluate("el => el.getBoundingClientRect().height") == original_height
    )
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.clock.run_for(duration - 1)
    assert notice.is_visible()
    page.clock.run_for(1)
    if reduced_motion == "no-preference":
        assert notice.get_attribute("data-phase") == "closing"
        assert notice.text_content() == "操作提示"
        assert notice.evaluate("el => el.inert")
        page.clock.run_for(120)
    assert notice.is_hidden()
    assert notice.text_content() == ""
    assert notice.bounding_box() is None
    assert page.locator(".project-bar").bounding_box() == original_position
    assert (
        page.locator("main").evaluate("el => el.getBoundingClientRect().height") == original_height
    )


@pytest.mark.parametrize(
    "first_tone,second_tone,second_message,duration",
    [
        ("success", "success", "第一条提示", 3000),
        ("success", "success", "第二条提示", 3000),
        ("success", "error", "第二条提示", 5000),
        ("error", "success", "第二条提示", 3000),
    ],
)
@pytest.mark.parametrize("during_exit", [False, True])
def test_new_notice_restarts_dismiss_timer(
    browser_page, ui_server, first_tone, second_tone, second_message, duration, during_exit
):
    page = browser_page
    ready(page, ui_server)
    page.clock.install(time=0)
    page.clock.pause_at(1000)
    show = """async ({message, tone}) => {
        const { show } = await import('/static/state.js');
        show(message, tone);
    }"""
    page.evaluate(show, {"message": "第一条提示", "tone": first_tone})
    first_duration = 5000 if first_tone == "error" else 3000
    page.clock.run_for(first_duration if during_exit else 2500)
    if during_exit:
        assert page.locator("#notice").get_attribute("data-phase") == "closing"
    page.evaluate(show, {"message": second_message, "tone": second_tone})
    page.clock.run_for(duration - 1)
    notice = page.locator("#notice")
    assert notice.is_visible()
    assert notice.text_content() == second_message
    assert notice.get_attribute("data-tone") == second_tone
    page.clock.run_for(1)
    assert notice.get_attribute("data-phase") == "closing"
    page.clock.run_for(120)
    assert notice.is_hidden()
    assert notice.text_content() == ""


@pytest.mark.parametrize("width", [1440, 390])
def test_notice_enter_and_exit_animations(browser_page, ui_server, width):
    page = browser_page
    page.set_viewport_size({"width": width, "height": 900})
    page.emulate_media(reduced_motion="no-preference")
    ready(page, ui_server)
    page.clock.install(time=0)
    page.clock.pause_at(1000)
    entrance = page.evaluate(
        """async () => {
            const { show } = await import('/static/state.js');
            show('动画提示');
            const notice = document.querySelector('#notice');
            const animation = notice.getAnimations()[0];
            animation.pause();
            animation.currentTime = 100;
            const result = {
                name: animation.animationName,
                duration: animation.effect.getTiming().duration,
                opacity: Number(getComputedStyle(notice).opacity),
                translate: getComputedStyle(notice).translate,
            };
            animation.finish();
            return result;
        }"""
    )
    assert entrance["name"] == "popover-enter"
    assert entrance["duration"] == 180
    assert 0 < entrance["opacity"] < 1
    assert entrance["translate"] != "none"
    page.clock.run_for(3000)
    exit_state = page.locator("#notice").evaluate(
        """notice => {
            const animation = notice.getAnimations()[0];
            animation.pause();
            animation.currentTime = 70;
            return {
                name: animation.animationName,
                duration: animation.effect.getTiming().duration,
                opacity: Number(getComputedStyle(notice).opacity),
            };
        }"""
    )
    assert exit_state["name"] == "notice-exit"
    assert exit_state["duration"] == 120
    assert 0 < exit_state["opacity"] < 1
    page.clock.run_for(120)
    assert page.locator("#notice").is_hidden()


@pytest.mark.parametrize("width", [1440, 390])
def test_long_notice_stays_in_viewport_when_scrolling(browser_page, ui_server, width):
    page = browser_page
    page.set_viewport_size({"width": width, "height": 600})
    page.emulate_media(reduced_motion="reduce")
    ready(page, ui_server)
    page.clock.install(time=0)
    page.clock.pause_at(1000)
    page.evaluate(
        """async () => {
            const { show } = await import('/static/state.js');
            show('LongErrorDetail'.repeat(200), 'error');
        }"""
    )
    notice = page.locator("#notice")
    before = notice.bounding_box()
    assert before["x"] >= 16
    assert before["x"] + before["width"] <= width - 16
    assert before["y"] >= page.locator(".topbar").bounding_box()["height"]
    assert before["y"] + before["height"] < 600
    assert notice.evaluate("el => el.scrollHeight > el.clientHeight")
    page.evaluate("window.scrollTo(0, 400)")
    assert page.evaluate("window.scrollY") > 0
    assert notice.bounding_box() == before
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize("width", [1440, 390])
def test_save_draft_notice_dismisses_and_keeps_saved_state(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server)
    load_existing(page, server)
    page.clock.install(time=0)
    page.clock.pause_at(1000)
    save_draft(page)
    page.get_by_text("草稿已保存，可稍后继续完善。", exact=True).wait_for()
    assert page.locator("#notice").is_visible()
    page.clock.run_for(2999)
    assert page.locator("#notice").is_visible()
    page.clock.run_for(1)
    assert page.locator("#notice").get_attribute("data-phase") == "closing"
    page.clock.run_for(120)
    assert page.locator("#notice").is_hidden()
    assert page.locator("#save-state").text_content() == "已保存"
    assert server.existing.is_file()


def assert_current_page(page, key):
    page.wait_for_function(
        "key => sessionStorage.getItem('autobench-page') === key",
        arg=key,
    )
    titles = {
        "config": "测试配置",
        "runs": "运行记录",
        "build-deploy": "构建部署",
        "performance": "性能工程",
    }
    page.locator(f"#page-{key}").wait_for()
    assert page.locator("[data-page].active").count() == 1
    assert page.locator("[data-page].active").get_attribute("data-page") == key
    selected = page.get_by_role("tab", selected=True)
    assert selected.count() == 1
    assert selected.inner_text() == titles[key]
    assert selected.get_attribute("tabindex") == "0"
    assert selected.get_attribute("aria-controls") == f"page-{key}"
    assert page.locator(f"#page-{key}").get_attribute("aria-labelledby") == selected.get_attribute(
        "id"
    )
    assert page.get_by_role("tabpanel").count() == 1
    assert (
        page.get_by_role("tabpanel").get_by_role("heading", name=titles[key], level=1, exact=True).count()
        == 1
    )
    assert page.get_by_role("tab", selected=False).evaluate_all(
        "tabs => tabs.every(tab => tab.tabIndex === -1)"
    )
    for other in titles.keys() - {key}:
        assert page.locator(f"#page-{other}").is_hidden()
        if other not in {"build-deploy", "performance"}:
            assert page.locator(f"#header-{other}").is_hidden()


@pytest.mark.parametrize("key", ["config", "runs"])
def test_reload_does_not_flash_config_while_script_or_api_is_loading(browser_page, ui_server, key):
    page = browser_page
    ready(page, ui_server)
    page.locator(f'[data-page="{key}"]').click()
    scripts, visible_while_loading = [], []

    def check_loading(route):
        visible_while_loading.extend(
            selector
            for selector in ["#startup-dialog", "#page-config", "#page-runs"]
            if page.locator(selector).is_visible()
        )
        route.continue_()

    page.route("**/static/app.js", lambda route: scripts.append(route))
    page.route("**/api/info", check_loading)
    page.reload(wait_until="commit")
    page.locator(".page-tabs").wait_for()
    assert page.locator("#page-config").is_hidden()
    assert page.locator("#header-config").is_hidden()
    assert page.locator("#header-runs").is_hidden()
    assert page.locator("[data-page].active").count() == 0
    assert page.get_by_role("tab", selected=True).count() == 0
    assert scripts
    with page.expect_response("**/api/info"):
        scripts[0].continue_()
    assert not visible_while_loading
    assert_current_page(page, key)
    assert page.locator("#startup-dialog").is_hidden()


@pytest.mark.parametrize("key", ["config", "runs"])
def test_tab_page_survives_reload_without_selected_run(browser_page, ui_server, key):
    page = browser_page
    ready(page, ui_server)
    page.locator(f'[data-page="{key}"]').click()
    page.reload()
    assert_current_page(page, key)
    if key == "runs":
        page.get_by_text("此目录暂无运行记录", exact=True).wait_for()
        assert page.locator("#state-location").text_content() == str(
            ui_server.config.policy.state_dir
        )
    assert page.evaluate("sessionStorage.getItem('autobench-selection')") is None


def test_config_editor_view_survives_reload(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server, startup_path=server.existing)
    open_system(page, "编辑系统配置 os2")
    system_id = page.get_by_label("系统标识 *", exact=True)
    page.reload()
    system_id.wait_for()
    assert system_id.input_value() == "os2"

    set_editor_mode(page, "yaml")
    page.reload()
    page.locator("#yaml-editor").wait_for()
    assert page.locator("#yaml-editor").input_value() == server.existing.read_text()
    set_editor_mode(page, "form")
    assert system_id.input_value() == "os2"

    load_existing(page, server)
    page.locator("#input-machines-0-ssh-host").wait_for()
    assert page.locator(".wizard-step[aria-current=step]").text_content() == "1连接机器"


def test_reload_restores_only_reachable_config_step(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server, startup_path=server.existing)
    open_step(page, "检查运行")
    document = yaml.safe_load(server.existing.read_text())
    document["machines"][0]["systems"] = []
    server.existing.write_text(yaml.safe_dump(document))

    page.reload()
    page.get_by_role("heading", name="尚未添加系统", exact=True).wait_for()
    assert page.locator(".wizard-step[aria-current=step]").text_content() == "2选择系统"
    assert page.locator("#wizard-step-4").is_disabled()


def test_run_detail_returns_to_filtered_list(browser_page, ui_server):
    from playwright.sync_api import expect

    from autobench.storage import Store

    page, server = browser_page, ui_server
    store = Store(server.config.policy.state_dir)
    run_id = store.create(server.config)
    store.set_run_status(run_id, "failed")
    store.close()
    ready(page, server)
    page.locator("#tab-runs").click()
    page.locator("#run-search").fill(run_id)
    page.locator("#run-filter").select_option("failed")
    row_action = page.get_by_role("button", name="查看详情", exact=True)
    cell = history_row(page, run_id).get_by_role("cell").first
    page.mouse.move(0, 0)
    resting_color = cell.evaluate("el => getComputedStyle(el).backgroundColor")
    row_action.click()
    assert page.locator("#runs-overview").is_hidden()
    assert page.evaluate("document.activeElement.id") == "back-to-runs"
    page.locator("#run-detail").get_by_text(run_id, exact=True).wait_for()
    page.locator("#back-to-runs").click()
    assert page.locator("#run-search").input_value() == run_id
    assert page.locator("#run-filter").input_value() == "failed"
    assert row_action.evaluate("e => e === document.activeElement")
    page.mouse.move(0, 0)
    expect(cell).to_have_css("background-color", resting_color)
    page.locator("#run-search").fill("no-match")
    page.get_by_role("button", name="清除筛选", exact=True).click()
    assert page.locator("#run-filter").input_value() == ""
    assert row_action.is_visible()


@pytest.mark.parametrize(
    "motion,colors", [("no-preference", "none"), ("reduce", "none"), ("reduce", "active")]
)
def test_run_view_motion_follows_committed_navigation(browser_page, ui_server, motion, colors):
    from playwright.sync_api import expect

    from autobench.storage import Store

    page, server = browser_page, ui_server
    page.emulate_media(reduced_motion=motion, forced_colors=colors)
    track_navigation_motion(page)
    store = Store(server.config.policy.state_dir)
    try:
        run_id = store.create(server.config)
        store.set_run_status(run_id, "failed")
    finally:
        store.close()
    ready(page, server, startup_path=server.existing)
    assert page.evaluate("window.navigationMotion") == []

    page.get_by_role("tab", name="运行记录").click()
    history = page.locator("#runs-overview")
    row_action = history.get_by_role("button", name="查看详情", exact=True)
    if motion == "no-preference":
        page.wait_for_function("() => window.navigationMotion.length === 1")

    # Navigation commits to the detail loading view before the server returns data.
    detail_route = f"**/api/runs/{run_id}?*"
    pending = []
    page.route(detail_route, lambda route: pending.append(route))
    with page.expect_request(detail_route):
        row_action.click()
    expect(page.get_by_role("status").filter(has_text="正在加载运行详情")).to_be_visible()
    expect(page.get_by_role("button", name="返回运行列表")).to_be_focused()
    if motion == "no-preference":
        page.wait_for_function("() => window.navigationMotion.length === 2")
        expect(page.locator("[data-navigation-motion]")).to_have_count(0)
    pending.pop().continue_()
    page.unroute(detail_route)
    detail = page.locator("#run-detail")
    expect(detail.get_by_text(run_id, exact=True)).to_be_visible()
    if colors == "active":
        expect(detail.get_by_role("progressbar", name="已结束任务")).to_have_css(
            "appearance", "auto"
        )

    page.get_by_role("button", name="返回运行列表", exact=True).press("Enter")
    expect(row_action).to_be_focused()
    expect(row_action).to_have_css("outline-style", "solid")
    if motion == "no-preference":
        page.wait_for_function("() => window.navigationMotion.length === 3")
    expect(history).to_have_css("opacity", "1")
    page.get_by_label("搜索运行", exact=True).fill("no-match")
    expect(history.get_by_text("没有匹配的运行记录", exact=True)).to_be_visible()
    assert not history.evaluate("el => el.getAnimations().length")
    targets = ["runs-overview", "run-selection", "runs-overview"]
    assert page.evaluate("window.navigationMotion") == (
        [[target, "page", 180, [0, 4]] for target in targets] if motion == "no-preference" else []
    )
    page.reload()
    expect(history).to_be_visible()
    assert page.evaluate("window.navigationMotion") == []
    expect(page.locator("[data-navigation-motion]")).to_have_count(0)


@pytest.mark.parametrize("key", ["config", "runs"])
def test_selected_run_does_not_override_page_after_reload(browser_page, ui_server, key):
    from autobench.storage import Store

    page, server = browser_page, ui_server
    history = server.root / "other-history"
    store = Store(history)
    run_id = store.create(server.config)
    store.close()
    ready(page, server)
    page.locator('[data-page="runs"]').click()
    page.locator("#change-location").click()
    page.wait_for_function(
        "() => document.querySelector('#file-selected').textContent !== ''",
    )
    page.locator("#file-path").fill(str(history))
    page.locator("#file-go").click()
    page.wait_for_function(
        "path => document.querySelector('#file-selected').textContent === path",
        arg=str(history),
    )
    page.locator("#file-confirm").click()
    page.get_by_role("button", name="查看详情", exact=True).click()
    page.locator("#run-detail").get_by_text(run_id, exact=True).wait_for()
    download = page.get_by_role("link", name="下载 Excel", exact=True)
    download.wait_for()
    report_requests = []
    page.on(
        "request", lambda req: report_requests.append(req.url) if "/report?" in req.url else None
    )
    page.locator(f'[data-page="{key}"]').click()
    for _ in range(2):
        report_requests.clear()
        page.reload()
        page.wait_for_function(
            "id => document.querySelector('#run-detail').textContent.includes(id)",
            arg=run_id,
        )
        assert_current_page(page, key)
        if key == "runs":
            download.wait_for()
        assert len(report_requests) == int(key == "runs")
    page.locator('[data-page="runs"]').click()
    page.locator("#run-detail").get_by_text(run_id, exact=True).wait_for()
    download.wait_for()
    assert len(report_requests) == 1
    assert page.locator("#runs-overview").is_hidden()
    page.locator("#back-to-runs").click()
    assert page.locator("#state-location").text_content() == str(history)
    assert page.get_by_role("button", name="查看详情", exact=True).count() == 1
    page.reload()
    assert_current_page(page, "runs")
    assert page.locator("#state-location").text_content() == str(history)
    assert page.locator("#run-detail").is_hidden()


@pytest.mark.parametrize("saved_page", [None, "unknown", "__proto__"])
def test_missing_or_invalid_page_defaults_to_config_with_saved_run(
    browser_page, ui_server, saved_page
):
    from autobench.storage import Store

    page, server = browser_page, ui_server
    store = Store(server.config.policy.state_dir)
    run_id = store.create(server.config)
    store.close()
    ready(page, server)
    page.evaluate(
        """({savedPage, selection}) => {
            sessionStorage.setItem('autobench-selection', JSON.stringify(selection));
            if (savedPage === null) sessionStorage.removeItem('autobench-page');
            else sessionStorage.setItem('autobench-page', savedPage);
        }""",
        {
            "savedPage": saved_page,
            "selection": {"id": run_id, "stateDir": str(server.config.policy.state_dir)},
        },
    )
    page.reload()
    page.wait_for_function(
        "id => document.querySelector('#run-detail').textContent.includes(id)",
        arg=run_id,
    )
    assert_current_page(page, "config")
    page.locator('[data-page="runs"]').click()
    page.locator("#run-detail").get_by_text(run_id, exact=True).wait_for()


def assert_log_preview_fills_drawer(drawer):
    bottom_gap = drawer.evaluate(
        """element => {
            const log = element.querySelector('#preview-content');
            const style = getComputedStyle(element);
            return element.getBoundingClientRect().bottom - log.getBoundingClientRect().bottom
                - parseFloat(style.paddingBottom) - parseFloat(style.borderBottomWidth);
        }"""
    )
    assert bottom_gap == pytest.approx(0, abs=1)


@pytest.mark.parametrize(("width", "text_size"), [(1440, 100), (390, 100), (320, 100), (1440, 200)])
def test_readable_run_names_and_nested_downloads(
    browser_page, ui_server, monkeypatch, width, text_size
):
    from playwright.sync_api import expect

    from autobench.storage import Store

    page, server = browser_page, ui_server
    name = "2026-11-03_14-30-25"
    with monkeypatch.context() as patch:
        patch.setattr("autobench.storage.time.strftime", lambda *args: name)
        store = Store(server.config.policy.state_dir)
        store.create(server.config)
        run_id = store.create(server.config)
        store.close()
    filename = "localhost.localdomain-2026-11-05-01.log"
    relative = f"server01/os1/ub/round-001/results/{filename}"
    result = server.config.policy.output_dir / run_id / relative
    result.parent.mkdir(parents=True)
    result.write_text("readable archive result\n" * 300)
    page.set_viewport_size({"width": width, "height": 844})
    page.emulate_media(reduced_motion="reduce")
    if text_size == 200:

        def apply_text_zoom(route):
            response = route.fetch()
            route.fulfill(response=response, body=response.text() + "\nhtml { font-size: 200%; }")

        page.route("**/static/style.css", apply_text_zoom)
    ready(page, server)
    page.locator('[data-page="runs"]').click()
    row = history_row(page, run_id)
    row.get_by_role("button", name="查看详情", exact=True).click()
    page.locator("#run-detail").get_by_text(run_id, exact=True).wait_for()
    open_artifact_folder(page, PurePosixPath(relative).parent)
    page.emulate_media(reduced_motion="no-preference")
    artifact = page.locator(".artifact-row").filter(has_text=filename)
    preview = artifact.get_by_role("button", name="预览", exact=True)
    drawer = page.get_by_role("dialog", name=filename)
    close = drawer.get_by_role("button", name="关闭预览", exact=True)
    preview.scroll_into_view_if_needed()
    tree = page.locator("#run-detail .artifact-panel")
    tree_position = tree.bounding_box()
    drawer_element = page.locator("#preview-drawer")
    drawer_element.evaluate("""el => {
        const record = ({ animationName, propertyName, pseudoElement }) => {
            if (pseudoElement || (propertyName !== 'translate' && animationName !== 'dialog-enter'))
                return;
            const effect = el.getAnimations().find(animation =>
                animation.transitionProperty === 'translate' ||
                animation.animationName === 'dialog-enter').effect;
            window.previewEntrance = [effect.getTiming().duration, effect.getKeyframes()[0].translate];
        };
        el.addEventListener('transitionrun', record);
        el.addEventListener('animationstart', record);
    }""")
    preview.click()
    path = drawer.get_by_role("group", name="文件路径")
    path.get_by_text(relative, exact=True).wait_for()
    log = drawer.locator("#artifact-preview")
    assert log.text_content() == result.read_text()
    page.wait_for_function("() => window.previewEntrance")
    assert page.evaluate("window.previewEntrance") == [220, "100%"]
    expect(drawer).to_have_css("translate", "none")
    assert tree.bounding_box() == tree_position
    assert drawer.locator(".artifact-panel").count() == 0
    drawer_position = drawer.bounding_box()
    close_position = close.bounding_box()
    path_position = path.bounding_box()
    content = drawer.get_by_role("region", name="预览内容")
    content_position = content.bounding_box()
    assert drawer_position["y"] == pytest.approx(page.locator(".topbar").bounding_box()["height"])
    assert drawer_position["x"] > 0
    assert drawer_position["x"] + drawer_position["width"] <= width
    assert_log_preview_fills_drawer(drawer)
    assert drawer.evaluate("element => element.scrollWidth === element.clientWidth")
    assert content.evaluate("element => element.scrollWidth === element.clientWidth")
    assert (
        log.evaluate("element => getComputedStyle(element).fontSize")
        == f"{13 * text_size / 100:g}px"
    )
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        Path(output).mkdir(parents=True, exist_ok=True)
        page.screenshot(
            path=Path(output) / f"log-preview-{width}-{text_size}.png", animations="disabled"
        )
    inside = (content_position["x"] + 30, content_position["y"] + 30)
    outside = (drawer_position["x"] / 2, 200)
    page.mouse.click(*inside)
    assert drawer.is_visible()
    page.mouse.wheel(0, 3000)
    page.wait_for_function("() => document.querySelector('#preview-content').scrollTop > 0")
    assert close.bounding_box() == close_position
    assert path.bounding_box() == path_position
    page.mouse.down()
    page.mouse.move(*outside, steps=4)
    page.mouse.up()
    assert drawer.is_visible()
    page.mouse.click(*outside)
    drawer.wait_for(state="hidden")
    assert preview.evaluate("button => document.activeElement === button")
    preview.click()
    assert drawer.locator("#preview-content").evaluate("element => element.scrollTop") == 0
    expect(drawer).to_have_css("opacity", "1")
    expect(drawer).to_have_css("translate", "none")
    exit_frame = close.evaluate(
        """button => {
            const drawer = button.closest('dialog');
            const bounds = () => Array.from(drawer.children, child => {
                const { x, y, width, height } = child.getBoundingClientRect();
                return [x, y, width, height];
            });
            const before = bounds();
            button.click();
            const fade = drawer.getAnimations().find(animation =>
                animation.transitionProperty === 'opacity'
            );
            const slide = drawer.getAnimations().find(animation =>
                animation.transitionProperty === 'translate'
            );
            for (const animation of [fade, slide]) {
                if (animation) animation.currentTime = animation.effect.getTiming().duration / 2;
            }
            return {
                before,
                during: bounds(),
                opacity: Number(getComputedStyle(drawer).opacity),
                durations: [fade, slide].map(animation => animation?.effect.getTiming().duration),
                interactive: getComputedStyle(drawer).pointerEvents,
                supportsExit: CSS.supports('interactivity: inert') &&
                    CSS.supports('overlay: auto') && CSS.supports('transition-behavior: allow-discrete'),
            };
        }"""
    )
    if exit_frame["supportsExit"]:
        assert 0 < exit_frame["opacity"] < 1
        assert exit_frame["durations"] == [160, 160]
        assert exit_frame["interactive"] == "none"
        for during, before in zip(exit_frame["during"], exit_frame["before"], strict=True):
            assert during[0] > before[0]
            assert during[1:] == pytest.approx(before[1:], abs=1)
    drawer.wait_for(state="hidden")
    expect(preview).to_be_focused()
    page.emulate_media(reduced_motion="reduce")
    preview.click()
    close.wait_for()
    assert not drawer.evaluate("element => element.getAnimations().length")
    page.keyboard.press("Escape")
    drawer.wait_for(state="hidden")
    with page.expect_download() as downloaded_file:
        artifact.get_by_role("link", name="下载", exact=True).click()
    assert downloaded_file.value.suggested_filename == filename
    assert Path(downloaded_file.value.path()).read_text() == result.read_text()
    with page.expect_download() as downloaded_archive:
        page.get_by_role("link", name="下载完整归档", exact=True).click()
    assert downloaded_archive.value.suggested_filename == f"autobench-{run_id}.zip"
    with zipfile.ZipFile(downloaded_archive.value.path()) as zipped:
        assert zipped.read(f"{run_id}/{relative}") == result.read_bytes()


@pytest.mark.parametrize("width", [1440, 1024, 768, 390, 320])
def test_run_artifact_tree_groups_file_paths_and_keeps_expansion(browser_page, ui_server, width):
    from autobench.storage import Store

    page, server = browser_page, ui_server
    store = Store(server.config.policy.state_dir)
    run_id = store.create(server.config)
    store.close()
    root = server.config.policy.output_dir / run_id
    benchmark = "server01/os1/ub"
    first = f"{benchmark}/round-001"
    second = f"{benchmark}/round-002"
    report_name = "localhost.localdomain-" + "report" * 18 + ".html"
    files = {
        "summary.txt": "run summary",
        f"{benchmark}/build.stdout": "shared build log",
        f"{first}/run.stdout": "round one",
        f"{first}/results/{report_name}": "<html></html>",
        f"{second}/run.stdout": "round two",
    }
    for path, value in files.items():
        destination = root / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(value)
    page.set_viewport_size({"width": width, "height": 844})
    page.clock.install()
    ready(page, server)
    page.locator('[data-page="runs"]').click()
    page.get_by_role("button", name="查看详情", exact=True).click()
    root_tree = page.locator(".artifact-tree").first
    root_file = root_tree.locator(":scope > .artifact-row")
    root_filename = root_file.locator("strong").filter(has_text="summary.txt")
    root_filename.wait_for()
    folder_toggle = artifact_folder(page, "server01").locator(":scope > summary")
    toggle_start = folder_toggle.evaluate(
        "element => element.getBoundingClientRect().left + "
        "parseFloat(getComputedStyle(element).paddingInlineStart)"
    )
    assert toggle_start == pytest.approx(root_filename.bounding_box()["x"], abs=1)
    assert toggle_start == pytest.approx(
        root_file.locator(".file-location > summary").bounding_box()["x"], abs=1
    )
    assert artifact_folder(page, benchmark).get_attribute("open") is None
    open_artifact_folder(page, first)
    first_folder = artifact_folder(page, first)
    second_folder = artifact_folder(page, second)
    common = artifact_folder(page, benchmark).locator(":scope > .artifact-tree > .artifact-row")
    assert common.locator("strong").text_content() == "build.stdout"
    first_log = first_folder.get_by_role("button", name="预览", exact=True)
    second_log = second_folder.get_by_role("button", name="预览", exact=True)
    first_log.wait_for(state="visible")
    assert second_log.is_hidden()
    reports = artifact_folder(page, f"{first}/results")
    reports.locator(":scope > summary").click()
    reports.get_by_text(report_name, exact=True).wait_for(state="visible")
    assert reports.get_by_role("link", name="下载", exact=True).is_visible()
    assert reports.get_by_role("button", name="预览", exact=True).count() == 0
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    (root / first / "run.stderr").write_text("newly collected log")
    page.clock.fast_forward(10000)
    first_folder.get_by_text("run.stderr", exact=True).wait_for()
    assert reports.get_by_text(report_name, exact=True).is_visible()
    assert second_log.is_hidden()

    second_folder.locator(":scope > summary").press("Enter")
    second_log.click()
    drawer = page.get_by_role("dialog", name="run.stdout")
    drawer.wait_for()
    assert drawer.locator("#artifact-preview").text_content() == "round two"
    assert drawer.locator("#preview-path").text_content() == f"{second}/run.stdout"
    assert_log_preview_fills_drawer(drawer)
    page.keyboard.press("Escape")
    drawer.wait_for(state="hidden")
    with page.expect_download() as downloaded_file:
        second_folder.get_by_role("link", name="下载", exact=True).click()
    assert Path(downloaded_file.value.path()).read_text() == "round two"


@pytest.mark.parametrize("remembered", ["inspect", "unknown"])
def test_removed_or_unknown_page_returns_to_config(browser_page, ui_server, remembered):
    page = browser_page
    ready(page, ui_server)
    page.evaluate("value => sessionStorage.setItem('autobench-page', value)", remembered)
    page.reload()
    assert_current_page(page, "config")
    assert page.locator("#page-inspect, [data-page=inspect], .sidebar, #breadcrumb").count() == 0
    assert page.get_by_role("tab").count() == 4


def test_tabs_support_keyboard_navigation(browser_page, ui_server):
    page = browser_page
    ready(page, ui_server)
    config = page.get_by_role("tab", name="测试配置", exact=True)
    runs = page.get_by_role("tab", name="运行记录", exact=True)
    build = page.get_by_role("tab", name="构建部署", exact=True)
    performance = page.get_by_role("tab", name="性能工程", exact=True)
    config.focus()
    for key, selected, target in [
        ("ArrowRight", "runs", runs),
        ("ArrowRight", "build-deploy", build),
        ("ArrowRight", "performance", performance),
        ("ArrowRight", "config", config),
        ("ArrowLeft", "performance", performance),
        ("Home", "config", config),
        ("End", "performance", performance),
        ("ArrowLeft", "build-deploy", build),
        ("ArrowLeft", "runs", runs),
    ]:
        page.keyboard.press(key)
        assert_current_page(page, selected)
        assert target.evaluate("element => element === document.activeElement")
    page.keyboard.press("Tab")
    assert page.get_by_role("switch", name="深色模式").evaluate(
        "element => element === document.activeElement"
    )
    page.keyboard.press("Tab")
    assert page.locator("#page-runs").evaluate("element => element === document.activeElement")
    page.keyboard.press("Tab")
    assert page.locator("#use-config-location").evaluate(
        "element => element === document.activeElement"
    )
    page.keyboard.press("Tab")
    assert page.locator("#change-location").evaluate(
        "element => element === document.activeElement"
    )
    page.keyboard.press("Tab")
    assert page.locator("#run-search").evaluate("element => element === document.activeElement")


@pytest.mark.parametrize("width", [1920, 1440, 1200, 1101, 1100, 768, 700, 640, 390, 320])
def test_header_files_layout_and_independent_locations(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server)
    load_existing(page, server)
    long_dir = server.root / ("history-" + "long-path-" * 18)
    long_dir.mkdir()
    saved_path = long_dir / ("configuration-" * 10 + ".yaml")
    page.locator("#file-menu summary").click()
    page.locator("#save-as").click()
    page.locator("#save-path").fill(str(saved_path))
    page.locator("#path-confirm").click()
    page.wait_for_function(
        "path => document.querySelector('#file-location').textContent === path",
        arg=str(saved_path),
    )
    assert saved_path.is_file()
    page.locator("#input-machines-0-ssh-host").fill("unsaved.example")
    open_step(page, "运行设置")
    page.locator("#file-menu summary").click()
    assert page.locator(".menu-items").is_visible()
    page.locator("#tab-runs").click()
    assert_current_page(page, "runs")
    assert not page.locator("#file-menu").evaluate("el => el.open")
    page.locator("#change-location").click()
    page.wait_for_function("() => document.querySelector('#file-selected').textContent !== ''")
    page.locator("#file-path").fill(str(long_dir))
    page.locator("#file-go").click()
    page.wait_for_function(
        "path => document.querySelector('#file-selected').textContent === path",
        arg=str(long_dir),
    )
    page.locator("#file-confirm").click()
    page.wait_for_function(
        "path => document.querySelector('#state-location').textContent === path",
        arg=str(long_dir),
    )
    assert page.locator("#state-location").get_attribute("title") == str(long_dir)
    for key in ("config", "runs"):
        page.locator(f"#tab-{key}").click()
        assert_current_page(page, key)
        page.wait_for_function(
            """() => Math.abs(parseFloat(getComputedStyle(document.documentElement)
                .getPropertyValue('--header-offset')) -
                document.querySelector('.topbar').getBoundingClientRect().height) < 1"""
        )
        header = page.locator(f"#header-{key}").bounding_box()
        top = page.locator(".topbar").bounding_box()
        assert page.locator(".service-info").is_visible() == (width > 850)
        if key == "config":
            menu = page.locator("#file-menu summary").bounding_box()
            assert page.locator(".topbar #header-config").is_visible()
            assert header["y"] >= top["y"]
            assert header["y"] + header["height"] <= top["y"] + top["height"]
            assert menu["x"] + menu["width"] <= top["x"] + top["width"]
            page.locator("#file-menu summary").click()
            assert page.locator("#file-location").is_visible()
            menu_panel = page.locator("#file-menu .menu-items").bounding_box()
            assert menu_panel["x"] >= 0 and menu_panel["x"] + menu_panel["width"] <= width
            assert page.locator("#file-location").inner_text() == str(saved_path)
            page.locator("#change-config-path").click()
            assert page.locator("#save-path").input_value() == str(saved_path)
            page.get_by_role("button", name="取消", exact=True).click()
        else:
            assert header["y"] > top["y"] + top["height"]
            assert header["y"] + header["height"] < page.locator("#runs-overview").bounding_box()["y"]
            count = page.locator("#run-count").bounding_box()
            search = page.locator("#run-search").bounding_box()
            if width <= 600:
                assert count["y"] + count["height"] < search["y"]
            else:
                assert count["y"] + count["height"] / 2 == pytest.approx(
                    search["y"] + search["height"] / 2, abs=1
                )
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.evaluate("window.scrollTo(0, 400)")
        assert page.locator(".topbar").bounding_box()["y"] == 0
    page.locator("#tab-config").click()
    assert "运行设置" in page.locator('.wizard-step[aria-current="step"]').text_content()
    open_step(page, "连接机器")
    assert page.locator("#input-machines-0-ssh-host").input_value() == "unsaved.example"
    assert page.locator("#file-location").get_attribute("title") == str(saved_path)
    assert page.locator("#file-name").get_attribute("title") == str(saved_path)
    assert page.locator("#save-state").text_content() == "未保存"
    assert page.locator("#save-state").get_attribute("title") == "未保存"
    page.locator("#tab-runs").click()
    assert page.locator("#state-location").inner_text() == str(long_dir)
    page.locator("#use-config-location").click()
    page.wait_for_function(
        "path => document.querySelector('#state-location').textContent === path",
        arg=str(server.config.policy.state_dir),
    )


@pytest.mark.parametrize("width", [1440, 768, 390])
def test_header_mode_switch_supports_keyboard_and_keeps_source(browser_page, ui_server, width):
    page = browser_page
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, ui_server)
    load_existing(page, ui_server)
    open_step(page, "运行设置")
    header_height = page.locator(".topbar").bounding_box()["height"]
    toggle = page.locator("#mode-toggle")
    reveal_file_menu(page)
    assert page.locator("#header-config #mode-toggle").is_visible()
    assert page.locator(".editor-toolbar, #mode-form, #mode-yaml").count() == 0
    assert toggle.get_attribute("aria-checked") == "false"
    toggle.focus()
    page.keyboard.press("Space")
    page.locator("#yaml-panel").wait_for()
    assert toggle.get_attribute("aria-checked") == "true"
    assert page.locator("#wizard-steps").is_hidden()
    text = page.locator("#yaml-editor").input_value() + "\n# keep mode-switch comment\n"
    page.locator("#yaml-editor").fill(text)
    page.locator("#tab-runs").click()
    assert toggle.is_hidden()
    page.locator("#tab-config").click()
    assert toggle.get_attribute("aria-checked") == "true"
    assert page.locator("#yaml-editor").input_value() == text
    reveal_file_menu(page)
    toggle.focus()
    page.keyboard.press("Enter")
    page.locator("#config-layout").wait_for()
    assert toggle.get_attribute("aria-checked") == "false"
    assert "运行设置" in page.locator('.wizard-step[aria-current="step"]').text_content()
    set_editor_mode(page, "yaml")
    assert page.locator("#yaml-editor").input_value() == text
    assert page.locator(".topbar").bounding_box()["height"] == header_height
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def test_header_mode_switch_waits_for_parse_before_updating(browser_page, ui_server):
    page = browser_page
    ready(page, ui_server)
    set_editor_mode(page, "yaml")
    pending = []
    page.route("**/api/config/parse", lambda route: pending.append(route))
    toggle = page.locator("#mode-toggle")
    reveal_file_menu(page)
    toggle.click()
    page.wait_for_function(
        "() => document.querySelector('#mode-toggle').getAttribute('aria-busy') === 'true'"
    )
    assert len(pending) == 1
    assert toggle.get_attribute("aria-checked") == "true"
    assert page.locator("#yaml-panel").is_visible()
    page.keyboard.press("Enter")
    page.keyboard.press("Space")
    assert len(pending) == 1
    pending[0].continue_()
    page.wait_for_function(
        "() => document.querySelector('#mode-toggle').getAttribute('aria-checked') === 'false'"
    )
    assert toggle.is_enabled()
    assert page.locator("#config-layout").is_visible()


@pytest.mark.parametrize("width", [1440, 768, 390])
def test_tabs_keep_configuration_draft_and_step(browser_page, ui_server, width):
    page = browser_page
    page.set_viewport_size({"width": width, "height": 900})
    saved_path = ui_server.existing
    ready(page, ui_server, startup_path=saved_path)
    saved_text = saved_path.read_bytes()
    page.locator("#input-machines-0-ssh-host").fill("unsaved.example")
    open_step(page, "运行设置")
    page.get_by_role("tab", name="运行记录", exact=True).click()
    assert_current_page(page, "runs")
    page.get_by_role("tab", name="测试配置", exact=True).click()
    assert page.locator('.wizard-step[aria-current="step"]').count() == 1
    assert "运行设置" in page.locator('.wizard-step[aria-current="step"]').text_content()
    open_step(page, "连接机器")
    assert page.locator("#input-machines-0-ssh-host").input_value() == "unsaved.example"
    set_editor_mode(page, "yaml")
    text = page.locator("#yaml-editor").input_value() + "\n# unsaved tab draft\n"
    page.locator("#yaml-editor").fill(text)
    page.get_by_role("tab", name="运行记录", exact=True).click()
    page.get_by_role("tab", name="测试配置", exact=True).click()
    assert page.locator("#yaml-editor").is_visible()
    assert page.locator("#yaml-editor").input_value() == text
    assert page.locator("#save-state").text_content() == "未保存"
    assert saved_path.read_bytes() == saved_text
    assert page.locator(".brand").is_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize("width", [1440, 390])
def test_incomplete_prerequisites_disable_steps_before_and_after_reload(
    browser_page, ui_server, width
):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server)
    errors = page.locator("#config-errors")
    active_step = page.locator(".wizard-step[aria-current=step]")
    steps = page.locator(".wizard-step")
    edit_tests = page.get_by_role("button", name="编辑测试", exact=True)

    reveal_steps(page)
    assert steps.nth(1).is_disabled()
    assert steps.nth(1).evaluate("e => getComputedStyle(e).cursor") == "not-allowed"
    assert steps.nth(1).evaluate("e => getComputedStyle(e).color") != steps.nth(0).evaluate(
        "e => getComputedStyle(e).color"
    )
    assert edit_tests.is_disabled()
    steps.nth(1).evaluate("e => e.click()")
    assert active_step.get_attribute("id") == "wizard-step-0"
    assert errors.is_hidden()

    click_primary(page)
    assert "请填写主机地址。" in errors.inner_text()
    assert errors.locator(".error-link").first.evaluate("e => e === document.activeElement")

    page.locator("#input-machines-0-ssh-host").fill("localhost")
    page.locator("#input-machines-0-ssh-username").fill("bench")
    assert steps.nth(1).is_enabled()
    assert steps.nth(2).is_disabled()
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")

    for _ in range(2):
        page.reload()
        page.locator("#input-machines-0-ssh-host").wait_for()
        reveal_steps(page)
        assert steps.nth(1).is_enabled()
        assert all(step.is_disabled() for step in steps.all()[2:])
        target = steps.nth(4).bounding_box()
        page.mouse.click(target["x"] + target["width"] / 2, target["y"] + target["height"] / 2)
        assert active_step.get_attribute("id") == "wizard-step-0"
        assert errors.is_hidden()

    page.evaluate("async () => (await import('/static/config-view.js')).goToStep(4)")
    assert active_step.get_attribute("id") == "wizard-step-0"
    open_step(page, "选择系统")
    assert active_step.get_attribute("id") == "wizard-step-1"
    click_primary(page)
    assert "添加至少一个系统" in errors.inner_text()

    page.get_by_role("button", name="手动添加系统", exact=True).click()
    page.locator("#input-machines-0-systems-0-boot_entry").fill("0001")
    assert steps.nth(2).is_enabled()
    assert steps.nth(3).is_disabled()
    assert edit_tests.is_enabled()
    edit_tests.click()
    assert active_step.get_attribute("id") == "wizard-step-2"
    click_primary(page)
    assert "请选择服务器上的源码包。" in errors.inner_text()

    open_step(page, "连接机器")
    assert active_step.get_attribute("id") == "wizard-step-0"
    open_step(page, "设置测试")
    assert active_step.get_attribute("id") == "wizard-step-2"
    page.locator("#input-benchmarks-0-source_archive").fill(
        str(server.config.benchmarks[0].source_archive)
    )
    open_step(page, "检查运行")
    assert active_step.get_attribute("id") == "wizard-step-4"
    assert errors.is_hidden()
    open_step(page, "连接机器")
    page.locator("#input-machines-0-ssh-host").clear()
    assert steps.nth(4).is_disabled()
    click_primary(page)
    assert active_step.get_attribute("id") == "wizard-step-0"
    assert "请填写主机地址。" in errors.inner_text()


def test_wizard_password_connection_test_manual_system_files_save_run_and_cancel(
    browser_page, ui_server
):
    page, server = browser_page, ui_server
    ready(page, server)
    assert page.locator(".machine-connection h2").all_text_contents() == [
        "连接信息", "身份认证", "主机密钥校验", "代理设置", "远端环境"
    ]
    assert page.locator(".machine-connection .hint").count() == 0
    labels = page.locator(".machine-connection :is(.field-label label, label.field-label)")
    assert labels.count() == 9
    assert labels.evaluate_all(
        """labels => labels.every(label => {
            const style = getComputedStyle(label);
            return style.visibility === 'visible' && style.clipPath === 'none' &&
                label.getBoundingClientRect().bottom <= label.control.getBoundingClientRect().top;
        })"""
    )
    assert page.locator(".machine-connection input:visible").count() == 8
    host = page.locator("#input-machines-0-ssh-host").bounding_box()
    port = page.locator("#input-machines-0-ssh-port").bounding_box()
    assert host["y"] == port["y"] and port["width"] < 120
    username = page.locator("#input-machines-0-ssh-username").bounding_box()
    connect = page.get_by_role("button", name="连接测试", exact=True).bounding_box()
    assert connect["x"] > username["x"] + username["width"]
    assert username["y"] == host["y"] == connect["y"]
    assert username["height"] == host["height"] == connect["height"]
    alias = page.get_by_label("主机别名", exact=True).bounding_box()
    ignore = page.get_by_label("忽略主机密钥检查", exact=True).bounding_box()
    assert alias["x"] == pytest.approx(username["x"], abs=1)
    assert ignore["x"] == pytest.approx(host["x"], abs=1)
    password = page.get_by_label("登录密码 *", exact=True).bounding_box()
    assert ignore["y"] > password["y"] + password["height"]
    known_hosts = page.get_by_label("主机密钥文件", exact=True).bounding_box()
    browse = page.locator(".machine-known-hosts .browse-button").bounding_box()
    assert known_hosts["y"] == alias["y"] == browse["y"]
    assert page.locator(".field-mode").count() == 0
    click_primary(page)
    page.locator(".error-link").first.click()
    assert page.locator("#wizard-steps").is_visible()
    fill_connection(page, server)
    page.get_by_role("button", name="连接测试", exact=True).click()
    page.locator('.connection-test-status[data-phase="success"]').wait_for()
    click_primary(page)
    assert page.get_by_role("button", name="连接测试", exact=True).count() == 0
    assert page.get_by_text("检查连接及运行环境，不提交测试，也不切换操作系统。").count() == 0
    page.get_by_role("button", name="手动添加系统", exact=True).click()
    page.locator("#input-machines-0-systems-0-boot_entry").fill("0001")
    click_primary(page)
    page.locator('[data-field-path=\'["benchmarks",0,"source_archive"]\']').get_by_role(
        "button", name="选择…"
    ).click()
    page.get_by_role("button", name="source.tar.gz 文件", exact=True).click()
    page.locator("#file-confirm").click()
    click_primary(page)
    # The fourth step contains the full scheduling controls.
    assert page.locator("#wizard-steps [aria-current=step]").text_content() == "4运行设置"
    page.get_by_text("高级调度设置", exact=True).click()
    page.locator("#input-policy-state_dir").fill(str(server.config.policy.state_dir))
    page.locator("#input-policy-poll_interval").fill("0.02")
    page.locator("#input-policy-settle_seconds").fill("0")
    click_primary(page)
    click_primary(page)
    page.wait_for_function(
        "() => document.querySelector('#primary-action').textContent.includes('开始测试')"
    )
    saved = yaml.safe_load((server.root / "autobench.yaml").read_text())
    assert saved["machines"][0]["ssh"]["password"] == "browser-secret"
    assert (
        not saved["machines"][0]["ssh"]["agent"]
        and saved["machines"][0]["ssh"]["client_keys"] == []
    )
    assert saved["machines"][0]["systems"][0]["boot_entry"] == "0001"
    click_primary(page)
    page.get_by_role("button", name="取消运行", exact=True).wait_for()
    assert_current_page(page, "runs")
    page.reload()
    assert_current_page(page, "runs")
    page.get_by_role("button", name="取消运行", exact=True).click()
    page.wait_for_function(
        "() => document.querySelector('#run-detail').textContent.includes('运行已取消')"
    )
    machine = saved["machines"][0]
    open_artifact_folder(
        page, f'{machine["id"]}/{machine["systems"][0]["id"]}/{saved["benchmarks"][0]["id"]}/round-001'
    )
    page.locator(".artifact-row").filter(has_text="run.stdout").get_by_role(
        "button", name="预览"
    ).click()
    page.wait_for_function(
        "() => document.querySelector('#artifact-preview').textContent.includes('fixture benchmark finished')"
    )
    page.get_by_role("button", name="关闭预览", exact=True).click()
    with page.expect_download() as info:
        page.get_by_role("link", name="下载完整归档").click()
    assert info.value.suggested_filename.endswith(".zip")
    assert not set(page.locator(".artifact-name strong").all_text_contents()) & REMOVED_OUTPUTS
    with zipfile.ZipFile(info.value.path()) as zipped:
        assert not {PurePosixPath(name).name for name in zipped.namelist()} & REMOVED_OUTPUTS
    assert len(server.world.starts) == 1


def test_auth_switches_are_exclusive_and_show_only_selected_controls(browser_page, ui_server):
    page = browser_page
    ready(page, ui_server)
    help_text = page.locator(".machine-connection .auth-editor :is(.hint, .callout)")
    page.locator("#input-machines-0-ssh-password").fill("remember-me")
    page.get_by_label("认证方式", exact=True).select_option("key")
    assert page.locator("#input-machines-0-ssh-password").count() == 0
    assert help_text.count() == 0
    page.locator("#input-machines-0-ssh-client_keys-0").fill("./id_key")
    page.get_by_label("密钥来源", exact=True).select_option("agent")
    assert page.locator("#input-machines-0-ssh-client_keys-0").count() == 0
    assert help_text.count() == 0
    page.get_by_label("认证方式", exact=True).select_option("password")
    assert page.locator("#input-machines-0-ssh-password").input_value() == "remember-me"
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    result = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert result["machines"][0]["ssh"]["password"] == "remember-me"
    assert (
        result["machines"][0]["ssh"]["client_keys"] == []
        and result["machines"][0]["ssh"]["agent"] is False
    )


def check_single_line_options(page, control):
    from playwright.sync_api import expect

    control.scroll_into_view_if_needed()
    control.press("Space")
    options = (
        page.get_by_role("listbox").get_by_role("option")
        if control.get_attribute("aria-expanded") == "true"
        else control.locator("option")
    )
    expect(options.last).to_be_visible()
    assert options.evaluate_all("""options => options.every(option => {
        const label = new Range();
        label.selectNodeContents(option);
        const lines = [...label.getClientRects()];
        const bounds = option.getBoundingClientRect();
        return lines.length === 1 && lines[0].left >= bounds.left &&
            lines[0].right <= bounds.right && bounds.left >= 0 &&
            bounds.right <= document.documentElement.clientWidth;
    })""")
    return options


@pytest.mark.parametrize("fallback", [False, True])
@pytest.mark.parametrize("width", [1440, 390])
def test_auth_menu_expands_below_select(browser_page, ui_server, fallback, width):
    from playwright.sync_api import expect

    page = browser_page
    page.set_viewport_size({"width": width, "height": 844})
    if fallback:
        page.add_init_script("""const supports = CSS.supports.bind(CSS);
            CSS.supports = (...args) => args[0] !== 'appearance: base-select' && supports(...args);
        """)

        def disable_native_picker(route):
            response = route.fetch()
            route.fulfill(
                response=response,
                body=response.text().replace(
                    "@supports (appearance: base-select)", "@supports (appearance: unsupported)"
                ),
            )

        page.route("**/static/style.css", disable_native_picker)
    ready(page, ui_server)
    auth = page.get_by_role("combobox", name="认证方式", exact=True)
    if fallback:
        menu = page.get_by_role("listbox", name="认证方式", exact=True)
        option = menu.get_by_role("option", name="密钥认证", exact=True)
        selected = menu.get_by_role("option", name="密码认证", exact=True)
    else:
        option = auth.locator('option[value="key"]')
        selected = auth.locator('option[value="password"]')
        expect(auth).to_have_css("align-items", "center")

    expect(auth).to_have_css("border-color", "rgb(118, 137, 166)")
    expect(auth).to_have_css("border-radius", "10px")
    auth.click()
    expect(option).to_be_visible()
    trigger, row = auth.bounding_box(), option.bounding_box()
    assert row["y"] >= trigger["y"] + trigger["height"]
    keyboard_focus = auth.evaluate("el => el.matches(':focus-visible')")
    expect(auth).to_have_css("outline-style", "solid" if keyboard_focus else "none")
    expect(auth).to_have_css(
        "border-color", "rgb(30, 64, 175)" if keyboard_focus else "rgb(77, 131, 220)"
    )
    expect(auth).to_have_css("box-shadow", "rgba(59, 130, 246, 0.1) 0px 0px 0px 3px")
    expect(selected).to_have_css("background-color", "rgb(232, 241, 255)")
    expect(selected).to_have_css("border-radius", "8px")
    assert "data:image/svg+xml" in selected.evaluate("e => getComputedStyle(e).backgroundImage")
    option.hover()
    expect(option).to_have_css("background-color", "rgb(241, 246, 255)")
    option.click()
    expect(auth).to_have_value("key")

    auth.press("Space")
    expect(option).to_be_visible()
    page.keyboard.press("Escape")
    if fallback:
        assert page.locator("#select-menu").evaluate("el => el.inert && el.hidden")
        assert auth.get_attribute("aria-expanded") is None
    else:
        assert not auth.evaluate("el => el.matches(':open')")
    expect(option).to_be_hidden()
    expect(auth).to_be_focused()
    expect(auth).to_have_value("key")

    auth.press("Space")
    expect(option).to_be_visible()
    page.get_by_role("heading", name="身份认证", exact=True).click()
    expect(option).to_be_hidden()
    auth.press("Space")
    page.keyboard.press("ArrowUp")
    page.keyboard.press("Enter")
    expect(auth).to_have_value("password")

    trigger = auth.bounding_box()
    page.set_viewport_size({"width": width, "height": int(trigger["y"] + trigger["height"]) + 36})
    auth.click()
    expect(option).to_be_visible()
    trigger, row = auth.bounding_box(), option.bounding_box()
    assert row["y"] + row["height"] <= trigger["y"]


def test_existing_advanced_values_and_comments_survive_viewing_and_editing(browser_page, ui_server):
    page, server = browser_page, ui_server
    raw = server.config.model_dump(mode="json")
    raw["future_data"] = {"preserve": [None, "", 0]}
    raw["machines"][0]["ssh"].update(
        password="mixed-secret", client_keys=["one", "two"], agent=True
    )
    raw["machines"][0]["systems"][0]["ssh"] = {"password": None, "client_keys": [], "proxy": None}
    raw["machines"][0]["systems"][0]["env"] = {
        "EMPTY": "",
        "NUM": "123",
        "LITERAL": "$PATH $(id) `id`",
    }
    text = "# preserve this comment\n" + yaml.safe_dump(raw)
    server.existing.write_text(text)
    ready(page, server)
    load_existing(page, server)
    assert page.get_by_label("认证方式", exact=True).input_value() == "custom"
    assert page.locator(".machine-connection .auth-editor :is(.hint, .callout)").count() == 0
    save_draft(page)
    page.wait_for_function(
        "() => !document.querySelector('#secondary-action').classList.contains('busy')"
    )
    assert server.existing.read_text() == text
    page.locator("#input-machines-0-ssh-host").fill("edited.local")
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    expected = json.loads(json.dumps(raw))
    expected["machines"][0]["ssh"]["host"] = "edited.local"
    assert yaml.safe_load(server.existing.read_text()) == expected
    open_step(page, "检查运行")
    click_primary(page)
    page.locator(".error-link").filter(has_text="future_data").click()
    page.locator("#yaml-panel").wait_for()
    assert yaml.safe_load(page.locator("#yaml-editor").input_value()) == expected


def test_connection_test_spinner_success_and_configuration_invalidation(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server)
    saved_path = server.root / "autobench.yaml"
    saved_text = saved_path.read_bytes()
    fill_connection(page, server)
    pending = []
    page.route("**/api/operations/*", lambda route: pending.append(route))
    connect = page.get_by_role("button", name="连接测试", exact=True)
    connect.click()
    status = page.locator('.connection-test-status[data-phase="running"]')
    status.wait_for()
    assert connect.is_disabled()
    icon = status.locator(".status-icon")
    assert icon.evaluate("e => getComputedStyle(e).animationName") == "status-spin"
    button_box, icon_box = connect.bounding_box(), icon.bounding_box()
    assert icon_box["x"] >= button_box["x"] + button_box["width"]
    assert button_box["y"] <= icon_box["y"] < button_box["y"] + button_box["height"]
    deadline = time.monotonic() + 5
    while not pending and time.monotonic() < deadline:
        page.wait_for_timeout(20)
    assert len(pending) == 1
    response = page.request.get(pending[0].request.url)
    assert set(response.json()["result"]) == {"checks"}
    pending[0].fulfill(response=response)
    status = page.locator('.connection-test-status[data-phase="success"]')
    status.wait_for()
    assert status.locator(".status-icon svg[aria-hidden=true]").count() == 1
    assert status.evaluate("e => getComputedStyle(e).color") == "rgb(22, 101, 52)"
    assert not connect.is_disabled()
    assert page.locator(".connection-test-panel button").count() == 1
    assert page.locator(".connection-test-panel > *").count() == 1
    card = page.locator(".machine-connection")
    before = card.bounding_box()
    page.locator("#input-machines-0-ssh-host").fill("different-host")
    stale = page.locator('.connection-test-status[data-phase="stale"]')
    stale.wait_for()
    assert stale.get_attribute("aria-label") == "连接信息或配置位置已改变，请重新测试。"
    assert stale.locator(".status-icon").count() == 1
    assert card.bounding_box() == before
    page.locator("#input-machines-0-ssh-host").fill("localhost")
    assert page.locator('.connection-test-status[data-phase="stale"]').count() == 1
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    assert (
        yaml.safe_load(page.locator("#yaml-editor").input_value())["machines"][0]["systems"] == []
    )
    assert saved_path.read_bytes() == saved_text


@pytest.mark.parametrize("width", [1440, 390])
@pytest.mark.parametrize(
    "failure_ids", [["connection"], ["uefi", "runtime", "dependencies", "disk"]]
)
def test_connection_test_failure_summary_and_retry(browser_page, ui_server, width, failure_ids):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    ready(page, server)
    fill_connection(page, server)
    checks = [
        {"id": name, "status": "failed", "message": "具体失败原因：" + "x" * 180}
        for name in failure_ids
    ]
    responses = [
        {"status": "completed", "result": {"checks": checks}},
        {"status": "running", "id": "retry"},
    ]
    page.route("**/api/connections/probe", lambda route: route.fulfill(json=responses.pop(0)))
    pending = []
    page.route("**/api/operations/retry", lambda route: pending.append(route))
    connect = page.get_by_role("button", name="连接测试", exact=True)
    fields = page.locator(".machine-connection-fields")
    connect.click()
    status = page.locator('.connection-test-status[data-phase="error"]')
    status.wait_for()
    assert status.locator(".status-icon svg[aria-hidden=true]").count() == 1
    assert status.evaluate("e => getComputedStyle(e).color") == "rgb(180, 35, 24)"
    labels = {
        "connection": "SSH 连接",
        "uefi": "UEFI 启动项",
        "runtime": "运行环境",
        "dependencies": "基础命令",
        "disk": "可用空间",
    }
    assert status.locator(".status-message").text_content() == "；".join(
        f"{labels[item['id']]}：{item['message']}" for item in checks
    )
    button_box, status_box = connect.bounding_box(), status.bounding_box()
    assert status_box["y"] >= button_box["y"] + button_box["height"]
    assert status_box["width"] >= button_box["width"]
    assert status.locator(".status-icon").bounding_box()["x"] >= status_box["x"] + 8
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    connect.click()
    running = page.locator('.connection-test-status[data-phase="running"]')
    running.wait_for()
    spinner_box = running.bounding_box()
    fields_box = fields.bounding_box()
    assert spinner_box["x"] >= button_box["x"] + button_box["width"] + 8
    assert spinner_box["x"] + spinner_box["width"] <= fields_box["x"] + fields_box["width"]
    assert page.locator(".status-message").count() == 0
    deadline = time.monotonic() + 5
    while not pending and time.monotonic() < deadline:
        page.wait_for_timeout(20)
    assert pending
    pending[0].fulfill(
        json={
            "status": "completed",
            "result": {"checks": [{"id": "connection", "status": "passed", "message": "通过"}]},
        }
    )
    success = page.locator('.connection-test-status[data-phase="success"]')
    success.wait_for()
    assert success.bounding_box() == spinner_box
    assert not connect.is_disabled()


@pytest.mark.parametrize("failure", ["request", "network", "operation", "empty"])
def test_connection_test_errors_are_inline(browser_page, ui_server, failure):
    page, server = browser_page, ui_server
    ready(page, server)
    fill_connection(page, server)

    def respond(route):
        if failure == "request":
            route.fulfill(status=422, json={"detail": "连接参数不合法"})
        elif failure == "network":
            route.abort()
        elif failure == "operation":
            route.fulfill(json={"status": "failed", "error": "连接操作执行失败"})
        else:
            route.fulfill(json={"status": "completed", "result": {"checks": []}})

    page.route("**/api/connections/probe", respond)
    page.get_by_role("button", name="连接测试", exact=True).click()
    status = page.locator('.connection-test-status[data-phase="error"]')
    status.wait_for()
    expected = {
        "request": "连接参数不合法",
        "network": "无法连接 Web 服务，请检查服务是否仍在运行。",
        "operation": "连接操作执行失败",
        "empty": "未获取到检查结果，请重试。",
    }
    assert status.locator(".status-message").text_content() == expected[failure]
    assert not page.get_by_role("button", name="连接测试", exact=True).is_disabled()


@pytest.mark.parametrize("old_failure", [False, True])
def test_connection_test_ignores_outdated_completion(browser_page, ui_server, old_failure):
    page, server = browser_page, ui_server
    ready(page, server)
    fill_connection(page, server)
    pending = []
    page.route("**/api/connections/probe", lambda route: pending.append(route))
    connect = page.get_by_role("button", name="连接测试", exact=True)
    connect.click()
    page.locator('.connection-test-status[data-phase="running"]').wait_for()
    assert len(pending) == 1
    page.locator("#input-machines-0-ssh-host").fill("different-host")
    page.locator('.connection-test-status[data-phase="stale"]').wait_for()
    connect.click()
    page.locator('.connection-test-status[data-phase="running"]').wait_for()
    assert len(pending) == 2
    pending[1].fulfill(
        json={
            "status": "completed",
            "result": {
                "checks": [{"id": "connection", "status": "failed", "message": "新连接失败"}]
            },
        }
    )
    page.locator('.connection-test-status[data-phase="error"]').wait_for()
    older = (
        {"status": "failed", "error": "旧连接失败"}
        if old_failure
        else {
            "status": "completed",
            "result": {"checks": [{"id": "connection", "status": "passed", "message": "通过"}]},
        }
    )
    with page.expect_response("**/api/connections/probe"):
        pending[0].fulfill(json=older)
    page.wait_for_timeout(50)
    assert page.locator(".status-message").text_content() == "SSH 连接：新连接失败"
    assert not connect.is_disabled()


@pytest.mark.parametrize("width", [1440, 390])
def test_warmup_defaults_toggle_save_reload_and_yaml_roundtrip(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    raw = server.config.model_dump(mode="json")
    del raw["benchmarks"][0]["warmup"]
    raw["benchmarks"][0]["repetitions"] = 3
    server.existing.write_text(yaml.safe_dump(raw))
    ready(page, server)
    load_existing(page, server)
    open_step(page, "设置测试")
    control = page.get_by_role("checkbox", name="预热", exact=True)
    assert control.is_checked()
    assert "先完整运行 1 轮，预热结果不保存" in page.locator("#config-body").text_content()
    plan = page.locator("#config-plan")
    assert plan.locator(".plan-test-rounds strong").text_content() == "3"
    assert plan.locator(".plan-test-warmup").text_content() == "另预热 1 轮 · 不保存结果"
    expected_jobs = str(len(raw["machines"][0]["systems"]) * 3)
    assert plan.locator(".plan-figure strong").text_content() == expected_jobs
    # Viewing a missing field does not modify the original YAML.
    set_editor_mode(page, "yaml")
    assert (
        "warmup" not in yaml.safe_load(page.locator("#yaml-editor").input_value())["benchmarks"][0]
    )
    set_editor_mode(page, "form")
    control.uncheck()
    assert plan.locator(".plan-test-warmup").text_content() == "预热已关闭"
    assert plan.locator(".plan-figure strong").text_content() == expected_jobs
    control.press("Space")
    assert control.is_checked()
    assert control.evaluate("input => document.activeElement === input")
    control.press("Space")
    assert not control.is_checked()
    open_step(page, "检查运行")
    table = page.locator("#config-body table")
    assert "正式轮数" in table.text_content() and "预热" in table.text_content()
    assert all("关闭" in row.text_content() for row in table.locator("tbody tr").all())
    assert table.evaluate("table => table.scrollWidth <= table.clientWidth")
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    assert yaml.safe_load(server.existing.read_text())["benchmarks"][0]["warmup"] is False
    page.reload()
    page.locator("#config-body table").wait_for()
    open_step(page, "设置测试")
    assert not control.is_checked()
    set_editor_mode(page, "yaml")
    document = yaml.safe_load(page.locator("#yaml-editor").input_value())
    document["benchmarks"][0]["warmup"] = True
    page.locator("#yaml-editor").fill(yaml.safe_dump(document))
    set_editor_mode(page, "form")
    assert control.is_checked()
    assert plan.locator(".plan-test-rounds strong").text_content() == "3"
    assert plan.locator(".plan-test-warmup").text_content() == "另预热 1 轮 · 不保存结果"
    assert page.evaluate("() => document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize("width", [1440, 768, 390])
def test_warmup_alignment_and_pointer_vs_keyboard_focus(browser_page, ui_server, width):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    ready(page, server)
    load_existing(page, server)
    open_step(page, "设置测试")
    rounds = page.locator(".benchmark-rounds")
    formal = page.locator("#input-benchmarks-0-repetitions")
    control = page.get_by_role("checkbox", name="预热", exact=True)
    labels = rounds.locator(".field-label").all()
    assert abs(labels[0].bounding_box()["y"] - labels[1].bounding_box()["y"]) <= 1
    formal_box, switch_box = formal.bounding_box(), control.bounding_box()
    assert (
        abs(formal_box["y"] + formal_box["height"] / 2 - switch_box["y"] - switch_box["height"] / 2)
        <= 1
    )
    hints = rounds.locator(".field > .hint").all()
    assert abs(hints[0].bounding_box()["y"] - hints[1].bounding_box()["y"]) <= 1

    control.click()
    assert not control.is_checked()
    assert control.evaluate("input => getComputedStyle(input).outlineStyle") == "none"
    assert (
        page.locator(".warmup-setting").evaluate("label => getComputedStyle(label).outlineStyle")
        == "none"
    )
    rounds.locator(".warmup-field > .field-label").click()
    assert control.is_checked()
    assert control.evaluate("input => getComputedStyle(input).outlineStyle") == "none"

    formal.focus()
    expect(formal).to_have_css("border-width", "1px")
    expect(formal).to_have_css("border-color", "rgb(30, 64, 175)")
    expect(formal).to_have_css("border-radius", "10px")
    expect(formal).to_have_css("box-shadow", "rgba(59, 130, 246, 0.1) 0px 0px 0px 3px")
    expect(formal).to_have_css("outline-style", "solid")
    expect(formal).to_have_css("outline-offset", "-1px")
    page.keyboard.press("Tab")
    assert control.evaluate("input => document.activeElement === input")
    assert control.evaluate("input => input.matches(':focus-visible')")
    expect(control).to_have_css("outline-style", "solid")
    expect(formal).to_have_css("border-color", "rgb(118, 137, 166)")
    expect(formal).to_have_css("box-shadow", "none")
    control.press("Space")
    assert not control.is_checked()
    assert control.evaluate("input => input.matches(':focus-visible')")
    assert (
        page.locator(".warmup-setting").evaluate("label => getComputedStyle(label).outlineStyle")
        == "none"
    )
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize(
    "width,text_size", [(1280, 100), (1440, 100), (1920, 100), (390, 100), (720, 200)]
)
def test_fields_use_shared_focus_ring_and_buttons_keep_neutral_focus(
    browser_page, ui_server, width, text_size
):
    from playwright.sync_api import expect

    page = browser_page
    page.set_viewport_size({"width": width, "height": 900})
    if text_size != 100:
        def apply_text_zoom(route):
            response = route.fetch()
            route.fulfill(
                response=response,
                body=response.text() + f"\nhtml {{ font-size: {text_size}%; }}",
            )

        page.route("**/static/style.css", apply_text_zoom)
    ready(page, ui_server)
    address = page.locator("#input-machines-0-ssh-host")
    address.click()
    keyboard_focus = address.evaluate("el => el.matches(':focus-visible')")
    expect(address).to_have_css("border-top-width", "1px")
    expect(address).to_have_css(
        "border-top-color", "rgb(30, 64, 175)" if keyboard_focus else "rgb(77, 131, 220)"
    )
    expect(address).to_have_css("outline-style", "solid" if keyboard_focus else "none")
    expect(address).to_have_css("box-shadow", "rgba(59, 130, 246, 0.1) 0px 0px 0px 3px")
    if (output := os.getenv("AUTOBENCH_UI_SCREENSHOTS")) and width == 1440:
        Path(output).mkdir(parents=True, exist_ok=True)
        page.screenshot(path=Path(output) / "input-focus.png", animations="disabled")

    page.keyboard.press("Tab")
    select = page.locator(".machine-connection select:enabled").first
    select.focus()
    expect(select).to_have_css("outline-color", "rgb(30, 64, 175)")
    expect(select).to_have_css("outline-style", "solid")
    expect(select).to_have_css("outline-offset", "-1px")
    expect(select).to_have_css("box-shadow", "rgba(59, 130, 246, 0.1) 0px 0px 0px 3px")
    button = page.locator("#tab-runs")
    button.focus()
    expect(button).to_have_css("outline-color", "rgb(71, 85, 105)")
    expect(button).to_have_css("outline-style", "solid")


def test_warmup_status_shows_as_active_in_run_details(browser_page, ui_server):
    from autobench.storage import Store

    page, server = browser_page, ui_server
    store = Store(server.config.policy.state_dir)
    try:
        run_id = store.create(server.config)
        store.set_run_status(run_id, "running")
        store.update(store.jobs(run_id)[0]["id"], "warming_up")
    finally:
        store.close()
    ready(page, server)
    page.locator('[data-page="runs"]').click()
    page.get_by_role("button", name="查看详情", exact=True).click()
    detail = page.locator("#run-detail")
    detail.locator(".current-stage").wait_for()
    assert "预热中" in detail.locator(".current-stage").text_content()
    assert detail.locator(".stat").nth(1).text_content() == "1进行中"
    detail.get_by_role("cell", name="预热中", exact=True).wait_for()


@pytest.mark.parametrize("width", [1440, 390, 320])
def test_run_detail_hides_resolved_reason_and_translates_recovery(browser_page, ui_server, width):
    from playwright.sync_api import expect

    from autobench.storage import Store

    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 900})
    english = "target boot verified after lost reboot acknowledgement; ready to resume"
    translated = "已确认目标系统启动，等待恢复控制。"
    store = Store(server.config.policy.state_dir)
    try:
        run_id = store.create(server.config)
        recovering, failed = store.jobs(run_id)
        store.set_run_status(run_id, "paused")
        store.update(recovering["id"], "paused", reason=english)
        esp_error = (
            "cannot read the GRUB menu for Boot0029: "
            "the EFI system partition for Boot0029 is not mounted"
        )
        store.update(failed["id"], "failed", reason=esp_error)
        ready(page, server)
        page.locator('[data-page="runs"]').click()
        page.get_by_role("button", name="查看详情", exact=True).click()
        detail = page.locator("#run-detail")
        notice = detail.locator(".run-reason").filter(has_text=translated)
        expect(notice).to_have_attribute("data-tone", "warning")
        failure = detail.locator(".run-reason").filter(
            has_text="无法读取 Boot0029 的 GRUB 菜单。目标 EFI 系统分区尚未挂载。"
        )
        expect(failure).to_have_attribute("data-tone", "error")
        expect(detail.get_by_text(esp_error, exact=True)).to_have_count(0)
        summary = detail.locator("summary").filter(has_text="按机器与系统查看任务")
        scroller = detail.get_by_role("region", name="机器与系统任务表")
        expect(scroller).to_be_visible()
        detail.get_by_role("button", name="取消运行", exact=True).press("Tab")
        expect(summary).to_be_focused()
        expect(summary).to_have_css("outline-style", "solid")
        expect(summary).to_have_css("outline-color", "rgb(71, 85, 105)")
        summary.press("Enter")
        expect(scroller).to_be_hidden()
        summary.press("Space")
        expect(detail.get_by_text(translated, exact=True)).to_be_visible()
        expect(detail.get_by_text(english)).to_have_count(0)
        headers = detail.locator(".run-task-table thead tr")
        if width < 768:
            summary.press("Tab")
            expect(scroller).to_be_focused()
        if width == 320:
            scroller.evaluate("el => el.scrollLeft = el.scrollWidth")
            assert scroller.evaluate("el => el.scrollLeft") > 0
        column_edges = """rows => rows.map(row => [...row.cells].map(cell => {
            const { left, right } = cell.getBoundingClientRect();
            return [left, right];
        }))"""
        first, second = headers.evaluate_all(column_edges)
        assert first == second
        if (output := os.getenv("AUTOBENCH_UI_SCREENSHOTS")) and width == 1440:
            Path(output).mkdir(parents=True, exist_ok=True)
            page.screenshot(path=Path(output) / "run-table.png", animations="disabled")

        # An older controller can retain the previous reason while the job runs.
        store.update(recovering["id"], "running")
        store.set_run_status(run_id, "running")
        expect(detail.locator(".current-stage")).to_contain_text("运行中")
        expect(notice).to_have_count(0)
        expect(detail.get_by_text(translated, exact=True)).to_have_count(0)
        if width < 768:
            expect(scroller).to_be_focused()
        expect(failure).to_be_visible()
        assert headers.evaluate_all(column_edges) == [first, first]
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    finally:
        store.close()


def test_unixbench_tests_selection_save_reload_and_yaml_roundtrip(browser_page, ui_server):
    page, server = browser_page, ui_server
    raw = server.config.model_dump(mode="json")
    raw["benchmarks"][0]["tests"] = ["custom-test"]
    raw["benchmarks"][0]["args"] = ["-c", "1", "pipe"]
    server.existing.write_text(yaml.safe_dump(raw))
    ready(page, server)
    load_existing(page, server)
    open_step(page, "设置测试")
    selected = page.get_by_role("list", name="已选测试项")
    assert selected.get_by_role("listitem").all_text_contents() == ["custom-test"]
    page.get_by_role("checkbox", name="execl · 程序替换吞吐量", exact=True).check()
    page.get_by_role("checkbox", name="shell · shell1、shell8、shell16", exact=True).check()
    page.get_by_label("其他测试名", exact=True).fill("hanoi")
    page.get_by_role("button", name="添加测试项", exact=True).click()
    page.get_by_role("button", name="移除测试项 custom-test", exact=True).click()
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    result = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert result["benchmarks"][0]["tests"] == ["execl", "shell", "hanoi"]
    assert result["benchmarks"][0]["args"] == ["-c", "1", "pipe"]
    set_editor_mode(page, "form")
    page.get_by_role("checkbox", name="execl · 程序替换吞吐量", exact=True).wait_for()
    assert page.get_by_role("checkbox", name="execl · 程序替换吞吐量").is_checked()
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    assert yaml.safe_load(server.existing.read_text())["benchmarks"][0]["tests"] == [
        "execl",
        "shell",
        "hanoi",
    ]
    page.reload()
    shell = page.get_by_role("checkbox", name="shell · shell1、shell8、shell16")
    shell.wait_for()
    assert shell.is_checked()
    assert page.get_by_role("list", name="已选测试项").get_by_role(
        "listitem"
    ).all_text_contents() == ["execl", "shell", "hanoi"]
    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("() => document.documentElement.scrollWidth <= innerWidth")
    page.get_by_role("checkbox", name="execl · 程序替换吞吐量", exact=True).uncheck()
    page.get_by_role("button", name="移除测试项 hanoi", exact=True).click()
    page.get_by_role("button", name="清空选择", exact=True).click()
    assert page.get_by_role("list", name="已选测试项").count() == 0
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    result = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert result["benchmarks"][0]["tests"] == []
    assert result["benchmarks"][0]["args"] == ["-c", "1", "pipe"]


def test_unixbench_tests_legacy_defaults_and_invalid_custom_name(browser_page, ui_server):
    page, server = browser_page, ui_server
    raw = server.config.model_dump(mode="json")
    raw["benchmarks"][0].pop("tests")
    server.existing.write_text(yaml.safe_dump(raw))
    ready(page, server)
    load_existing(page, server)
    open_step(page, "设置测试")
    assert page.locator(".unixbench-tests input:checked").count() == 0
    custom = page.get_by_label("其他测试名", exact=True)
    for invalid in ("", "-c", "execl shell"):
        custom.fill(invalid)
        page.get_by_role("button", name="添加测试项", exact=True).click()
        assert not custom.evaluate("input => input.validity.valid")
        assert page.get_by_role("list", name="已选测试项").count() == 0
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    assert (
        "tests" not in yaml.safe_load(page.locator("#yaml-editor").input_value())["benchmarks"][0]
    )


def test_saved_response_does_not_clear_newer_edits(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server)
    load_existing(page, server)
    pending = []
    page.route("**/api/config/save", lambda route: pending.append(route))
    page.locator("#input-machines-0-ssh-username").fill("first-edit")
    save_draft(page)
    deadline = time.monotonic() + 5
    while not pending and time.monotonic() < deadline:
        page.wait_for_timeout(20)
    assert pending
    response = pending[0].fetch()
    page.locator("#input-machines-0-ssh-username").fill("later-edit")
    pending[0].fulfill(response=response)
    page.wait_for_function(
        "() => !document.querySelector('#secondary-action').classList.contains('busy')"
    )
    assert page.locator("#save-state").text_content() == "未保存"
    assert page.locator("#input-machines-0-ssh-username").input_value() == "later-edit"
    page.unroute("**/api/config/save")
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    assert (
        yaml.safe_load(server.existing.read_text())["machines"][0]["ssh"]["username"]
        == "later-edit"
    )


def test_mobile_and_validation_field_navigation(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server)
    load_existing(page, server)
    page.locator("#input-machines-0-ssh-port").fill("0")
    open_step(page, "检查运行")
    page.clock.install(time=0)
    page.clock.pause_at(1000)
    click_primary(page)
    page.locator("#config-errors").wait_for()
    page.locator(".error-link").first.click()
    assert page.locator("#input-machines-0-ssh-port").get_attribute("aria-invalid") == "true"
    page.clock.run_for(5160)
    assert page.locator("#notice").is_hidden()
    assert page.locator("#config-errors").is_visible()
    assert page.get_by_text("数值小于允许的下限", exact=True).is_visible()
    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("() => document.documentElement.scrollWidth <= innerWidth")
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    page.locator("#yaml-editor").fill("machines: [\n")
    set_editor_mode(page, "form", succeeds=False)
    assert page.locator("#yaml-editor").input_value() == "machines: [\n"
    assert page.locator("#yaml-panel").is_visible()


def test_plan_preview_tracks_systems_rounds_and_yaml_changes(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server)
    plan = page.locator("#config-plan")
    assert plan.locator(".plan-figure strong").text_content() == "0"
    raw = server.config.model_dump(mode="json")
    raw["policy"]["plan_name"] = "  YAML 测试计划  "
    raw["machines"][0]["systems"][0]["grub_entry"] = "advanced>linux-custom"
    raw["benchmarks"][0]["repetitions"] = 3
    other = {**raw["benchmarks"][0], "id": "second-benchmark", "repetitions": 2}
    raw["benchmarks"].append(other)
    systems = [system for machine in raw["machines"] for system in machine["systems"]]
    system_count = len(systems)
    set_editor_mode(page, "yaml")
    page.locator("#yaml-editor").fill(yaml.safe_dump(raw))
    set_editor_mode(page, "form")
    plan.wait_for(state="visible")
    assert plan.get_by_role("heading", name="YAML 测试计划", exact=True).is_visible()
    assert plan.locator(".plan-figure strong").text_content() == str(system_count * 5)
    assert plan.locator(".plan-route").get_by_role("listitem").all_text_contents() == [
        system["id"] for system in systems
    ]
    assert plan.locator(".plan-test").count() == len(raw["benchmarks"])
    plan.get_by_role("button", name="编辑测试", exact=True).click()
    page.locator("#input-benchmarks-0-repetitions").fill("4")
    assert plan.locator(".plan-figure strong").text_content() == str(system_count * 6)
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    assert plan.is_hidden()
    result = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert result["benchmarks"][0]["repetitions"] == 4
    saved_system = result["machines"][0]["systems"][0]
    assert saved_system["boot_entry"] == systems[0]["boot_entry"]
    assert saved_system["grub_entry"] == systems[0]["grub_entry"]
    assert "plan" not in result
    set_editor_mode(page, "form")
    plan.wait_for(state="visible")
    open_step(page, "运行设置")
    assert plan.is_visible()
    page.get_by_role("textbox", name="测试计划名称", exact=True).fill("   ")
    assert plan.get_by_role("heading", name="测试计划", exact=True).is_visible()
    page.set_viewport_size({"width": 390, "height": 844})
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def test_mobile_run_row_shows_plan_without_timestamps(browser_page, ui_server):
    from autobench.storage import Store

    page, server = browser_page, ui_server
    store = Store(server.config.policy.state_dir)
    run_id = store.create(server.config)
    store.close()
    page.set_viewport_size({"width": 390, "height": 844})
    ready(page, server)
    page.locator('[data-page="runs"]').click()
    action = page.get_by_role("button", name="查看详情", exact=True)
    action.wait_for()
    cells = page.locator("#runs-list tbody tr").first.locator("td")
    assert cells.count() == 4
    assert cells.nth(0).text_content() == "未命名"
    assert page.get_by_role("columnheader", name="测试计划", exact=True).count() == 1
    assert cells.nth(1).text_content()
    assert cells.nth(2).text_content()
    for cell in (cells.nth(0), cells.nth(2), action):
        box = cell.bounding_box()
        assert box["x"] >= 0 and box["x"] + box["width"] <= 390
    assert page.locator("#runs-list").evaluate("e => e.scrollWidth === e.clientWidth")
    action.click()
    page.locator("#run-detail").get_by_text(run_id, exact=True).wait_for()


@pytest.mark.parametrize("width,text_scale", [(1440, 1), (390, 1), (390, 2)])
def test_plan_name_survives_reload_and_appears_in_run_history(
    browser_page, ui_server, width, text_scale
):
    from playwright.sync_api import expect

    from autobench.storage import Store

    page, server = browser_page, ui_server
    with closing(Store(server.config.policy.state_dir)) as store:
        unnamed_id = store.create(server.config)
    page.set_viewport_size({"width": width, "height": 900})
    if text_scale == 2:

        def apply_text_zoom(route):
            response = route.fetch()
            route.fulfill(
                response=response,
                body=response.text() + "\nhtml { font-size: 200% !important; }",
            )

        page.route("**/static/style.css", apply_text_zoom)

    ready(page, server, startup_path=server.existing)
    open_step(page, "运行设置")
    field = page.get_by_role("textbox", name="测试计划名称", exact=True)
    preview_title = page.locator("#config-plan").get_by_role("heading", level=2)
    expect(field).to_have_value("")
    expect(preview_title).to_have_text("测试计划")
    name = "内核基准 <A/B> " + "BuildComparison" * 5
    field.fill(name)
    expect(preview_title).to_have_text(name)
    assert preview_title.evaluate("e => e.scrollWidth <= e.clientWidth")
    save_draft(page)
    expect(page.locator("#save-state")).to_have_text("已保存")
    assert yaml.safe_load(server.existing.read_text())["policy"]["plan_name"] == name

    page.reload()
    expect(field).to_have_value(name)
    expect(preview_title).to_have_text(name)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    open_step(page, "检查运行")
    click_primary(page)
    expect(page.get_by_role("button", name="开始测试", exact=True)).to_be_attached()
    with page.expect_response(
        lambda response: response.url.endswith("/api/runs") and response.request.method == "POST"
    ) as started:
        click_primary(page)
    assert started.value.status == 202
    run_id = started.value.json()["run_id"]
    page.locator("#back-to-runs").click()

    row = history_row(page, run_id)
    title = row.get_by_text(name, exact=True)
    expect(title).to_be_visible()
    unnamed = history_row(page, unnamed_id)
    expect(unnamed.get_by_text("未命名", exact=True)).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert title.evaluate("e => e.scrollWidth <= e.clientWidth")
    if width == 390:
        assert title.evaluate("e => e.clientHeight > parseFloat(getComputedStyle(e).lineHeight)")
    row.get_by_role("button", name="查看详情", exact=True).click()
    detail = page.locator("#run-detail")
    expect(detail.get_by_text(run_id, exact=True)).to_be_visible()
    expect(detail.get_by_role("heading", name=f"{name} 运行详情", exact=True)).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize("width,text_scale", [(1440, 1), (320, 1), (390, 2)])
def test_run_history_can_rename_and_clear_a_plan_name(browser_page, ui_server, width, text_scale):
    from playwright.sync_api import expect

    from autobench.storage import Store

    page, server = browser_page, ui_server
    config = server.config.model_copy(deep=True)
    config.policy.plan_name = "原测试计划"
    with closing(Store(config.policy.state_dir)) as store:
        run_id = store.create(config)
    page.set_viewport_size({"width": width, "height": 900})
    if text_scale == 2:

        def apply_text_zoom(route):
            response = route.fetch()
            route.fulfill(
                response=response,
                body=response.text() + "\nhtml { font-size: 200% !important; }",
            )

        page.route("**/static/style.css", apply_text_zoom)

    ready(page, server, startup_path=server.existing)
    page.get_by_role("tab", name="运行记录", exact=True).click()
    rename = page.get_by_role("button", name="修改测试计划名称", exact=True)
    dialog = page.get_by_role("dialog", name="修改测试计划名称", exact=True)
    field = dialog.get_by_role("textbox", name="测试计划名称", exact=True)
    save = dialog.get_by_role("button", name="保存名称", exact=True)
    rename.press("Enter")
    expect(field).to_have_value("原测试计划")
    expect(field).to_be_focused()
    expect(dialog.get_by_text(run_id, exact=False)).to_be_visible()
    assert dialog.evaluate("e => e.scrollWidth <= e.clientWidth")
    field.fill("未保存的名称")
    field.press("Escape")
    expect(dialog).to_be_hidden()
    expect(rename).to_be_focused()
    expect(page.get_by_text("原测试计划", exact=True)).to_be_visible()

    rename.click()
    name = "基准结果 <A/B> " + "BuildComparison" * 5
    field.fill(f"  {name}  ")
    endpoint = f"**/api/runs/{run_id}/rename"
    page.route(endpoint, lambda route: route.fulfill(status=503, json={"detail": "暂时无法保存"}))
    save.click()
    expect(dialog.get_by_role("alert")).to_have_text("暂时无法保存")
    expect(field).to_have_value(f"  {name}  ")
    page.unroute(endpoint)
    field.press("Enter")
    expect(dialog).to_be_hidden()
    expect(rename).to_be_focused()
    expect(page.get_by_text(name, exact=True)).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    page.reload()
    expect(page.get_by_text(name, exact=True)).to_be_visible()
    open_detail = history_row(page, run_id).get_by_role("button", name="查看详情", exact=True)
    detail = page.locator("#run-detail")
    open_detail.click()
    expect(detail.get_by_role("heading", name=f"{name} 运行详情", exact=True)).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.locator("#back-to-runs").click()
    rename.click()
    expect(field).to_have_value(name)
    field.fill("")
    save.click()
    expect(page.get_by_text("未命名", exact=True)).to_be_visible()
    page.reload()
    expect(page.get_by_text("未命名", exact=True)).to_be_visible()
    open_detail.click()
    expect(detail.get_by_text(run_id, exact=True)).to_be_visible()
    expect(detail.get_by_role("heading", name="运行详情", exact=True)).to_be_visible()


def test_system_groups_reset_independently(browser_page, ui_server):
    page, server = browser_page, ui_server
    raw = server.config.model_dump(mode="json")
    raw["machines"][0]["systems"][0]["ssh"] = {
        "host": "custom.local",
        "password": None,
        "client_keys": [],
        "proxy": None,
        "host_key_alias": None,
    }
    server.existing.write_text(yaml.safe_dump(raw))
    ready(page, server)
    load_existing(page, server)
    open_system(page, "os1")
    page.get_by_label("单独设置此系统的连接地址或用户名", exact=True).uncheck()
    page.get_by_text("系统高级设置", exact=True).click()
    page.get_by_label("连接代理", exact=True).select_option("inherit")
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    result = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert result["machines"][0]["systems"][0]["ssh"] == {
        "password": None,
        "client_keys": [],
        "host_key_alias": None,
    }
    assert result["machines"][0]["ssh"] == raw["machines"][0]["ssh"]
    set_editor_mode(page, "form")
    page.locator("#config-body").wait_for()
    page.get_by_label("单独设置此系统的认证方式", exact=True).uncheck()
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    result = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert result["machines"][0]["systems"][0]["ssh"] == {"host_key_alias": None}


def test_yaml_import_save_as_and_export_preserve_text(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server)
    text = "# browser-imported\nversion: 1\nmachines: []\nbenchmarks: []\n"
    page.locator("#import").set_input_files(
        {"name": "import.yaml", "mimeType": "text/yaml", "buffer": text.encode()}
    )
    page.get_by_text("已导入 YAML 内容，请确认服务器上的保存位置。", exact=True).wait_for()
    page.locator("#file-menu summary").click()
    page.locator("#save-as").click()
    path = server.root / "import-saved.yaml"
    page.locator("#save-path").fill(str(path))
    page.locator("#path-confirm").click()
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    assert path.read_text() == text
    page.locator("#file-menu summary").click()
    with page.expect_download() as info:
        page.locator("#export").click()
    assert Path(info.value.path()).read_text() == text


def test_checking_saved_yaml_skips_rewriting_and_tab_leaves_editor(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server, startup_path=server.existing)
    requests = []
    page.on("request", lambda request: requests.append(request.url))
    set_editor_mode(page, "yaml")
    editor = page.locator("#yaml-editor")
    editor.press("Tab")
    assert page.evaluate("document.activeElement.id") != "yaml-editor"
    assert page.locator("#primary-action").text_content() == "检查配置"
    click_primary(page)
    page.get_by_text("配置、源码包及本地 SSH 文件检查通过，可以开始测试。", exact=True).wait_for()
    assert not any(url.endswith("/api/config/save") for url in requests)
    assert not server.world.starts


def test_save_as_conflict_preserves_original_target(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server)
    original = server.existing.read_bytes()
    page.locator("#input-machines-0-ssh-host").fill("changed.example")
    page.locator("#file-menu summary").click()
    page.locator("#save-as").click()
    page.locator("#save-path").fill(str(server.existing))
    page.locator("#path-confirm").click()
    page.locator("#path-error").wait_for()
    assert "目标文件已存在" in page.locator("#path-error").inner_text()
    assert server.existing.read_bytes() == original
    page.get_by_role("button", name="取消", exact=True).click()
    assert page.locator("#file-location").text_content() == str(server.root / "autobench.yaml")
    assert page.locator("#input-machines-0-ssh-host").input_value() == "changed.example"
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    assert (
        yaml.safe_load((server.root / "autobench.yaml").read_text())["machines"][0]["ssh"]["host"]
        == "changed.example"
    )


def test_invalid_nested_document_keeps_source_accessible(browser_page, ui_server):
    page = browser_page
    ready(page, ui_server)
    text = "version: 1\nmachines: [null]\nbenchmarks: []\n"
    page.locator("#import").set_input_files(
        {"name": "broken.yaml", "mimeType": "text/yaml", "buffer": text.encode()}
    )
    page.get_by_text("配置结构需要修正", exact=True).wait_for()
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    assert page.locator("#yaml-editor").input_value() == text


def test_pending_cancel_has_explicit_completion_action(browser_page, ui_server):
    from autobench.storage import Store

    page, server = browser_page, ui_server
    store = Store(server.config.policy.state_dir)
    run_id = store.create(server.config)
    store.request_cancel(run_id)
    store.set_run_status(run_id, "paused")
    store.update(store.jobs(run_id)[0]["id"], "cancel_pending")
    store.close()
    page.add_init_script(
        "sessionStorage.setItem('autobench-page', 'runs');"
        "sessionStorage.setItem('autobench-selection', "
        + json.dumps(json.dumps({"id": run_id, "stateDir": str(server.config.policy.state_dir)}))
        + ")"
    )
    ready(page, server)
    page.locator("#tab-runs").click()
    page.get_by_role("button", name="继续处理取消", exact=True).click()
    page.wait_for_function(
        "() => document.querySelector('#run-detail').textContent.includes('运行已取消')"
    )
    assert not server.world.starts


@pytest.mark.parametrize("width", [1440, 390])
def test_host_key_switch_preserves_layout_values_and_system_override(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    raw = server.config.model_dump(mode="json")
    raw["machines"][0]["ssh"]["host_key_alias"] = "saved-alias"
    server.existing.write_text(yaml.safe_dump(raw))
    ready(page, server)
    load_existing(page, server)
    known_hosts = page.locator("#input-machines-0-ssh-known_hosts")
    alias = page.locator("#input-machines-0-ssh-host_key_alias")
    ignore = page.get_by_label("忽略主机密钥检查", exact=True)
    original = known_hosts.input_value()
    page.evaluate("document.fonts.ready")
    sections = page.locator(".machine-connection-section")
    measure = "elements => elements.map(e => [e.offsetTop, e.offsetWidth, e.offsetHeight])"
    before = sections.evaluate_all(measure)
    ignore.check()
    assert known_hosts.is_visible() and known_hosts.is_disabled()
    assert alias.is_visible() and alias.is_disabled()
    browse = page.locator(".machine-known-hosts .browse-button")
    assert browse.is_disabled()
    assert page.locator(".machine-alias-info").is_hidden()
    assert page.get_by_text("已忽略主机密钥检查", exact=True).count() == 0
    assert sections.evaluate_all(measure) == before
    page.evaluate("getSelection().removeAllRanges()")
    for control in (known_hosts, alias, browse):
        control.scroll_into_view_if_needed()
        box = control.bounding_box()
        x = box["x"] + box["width"] / 2
        y = box["y"] + box["height"] / 2
        assert page.evaluate(
            "([x, y]) => document.elementFromPoint(x, y).matches('.machine-host-keys:disabled')",
            [x, y],
        )
        page.mouse.click(x, y)
        assert page.evaluate("getSelection().rangeCount === 0")
    assert page.locator(".machine-host-keys :focus, dialog[open]").count() == 0
    ignore.uncheck()
    assert known_hosts.is_enabled() and known_hosts.input_value() == original
    assert alias.is_enabled() and alias.input_value() == "saved-alias"
    assert page.locator(".machine-alias-info").is_visible()
    assert sections.evaluate_all(measure) == before
    ignore.check()
    open_system(page, "os1")
    page.get_by_text("系统高级设置", exact=True).click()
    page.get_by_label("主机密钥检查", exact=True).select_option("verify")
    assert page.locator("#input-machines-0-systems-0-ssh-known_hosts").input_value() == original
    assert page.get_by_text("已忽略主机密钥检查", exact=True).count() == 0
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    data = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert data["machines"][0]["ssh"]["verify_host_key"] is False
    assert data["machines"][0]["systems"][0]["ssh"]["verify_host_key"] is True
    set_editor_mode(page, "form")
    page.locator("#config-body").wait_for()
    page.get_by_label("主机密钥检查", exact=True).select_option("inherit")
    assert page.locator("#input-machines-0-systems-0-ssh-known_hosts").count() == 0
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    data = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert "verify_host_key" not in data["machines"][0]["systems"][0]["ssh"]
    assert data["machines"][0]["ssh"]["known_hosts"] == original
    assert data["machines"][0]["ssh"]["host_key_alias"] == "saved-alias"


def test_ignore_host_key_allows_connection_test_and_validation_without_hosts(
    browser_page, ui_server
):
    page, server = browser_page, ui_server
    ready(page, server)
    saved_path = server.root / "autobench.yaml"
    saved_text = saved_path.read_bytes()
    page.locator("#input-machines-0-ssh-host").fill("localhost")
    page.locator("#input-machines-0-ssh-username").fill("bench")
    page.locator("#input-machines-0-ssh-password").fill("test-secret")
    page.locator("#input-machines-0-ssh-known_hosts").fill(str(server.root / "absent-hosts"))
    page.get_by_label("忽略主机密钥检查", exact=True).check()
    page.get_by_role("button", name="连接测试", exact=True).click()
    page.locator('.connection-test-status[data-phase="success"]').wait_for()
    assert saved_path.read_bytes() == saved_text
    data = server.config.model_dump(mode="json")
    data["machines"][0]["ssh"].update(verify_host_key=False, known_hosts="absent-hosts")
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    page.locator("#yaml-editor").fill(yaml.safe_dump(data))
    click_primary(page)
    page.wait_for_function(
        "() => document.querySelector('#primary-action').textContent.includes('开始测试')"
    )
    assert (
        yaml.safe_load((server.root / "autobench.yaml").read_text())["machines"][0]["ssh"][
            "verify_host_key"
        ]
        is False
    )


@pytest.mark.parametrize("width", [1440, 390])
@pytest.mark.parametrize("value", ["0001", "", "00AB"])
def test_boot_entry_identification_spinner_choices_and_selection(
    browser_page, ui_server, width, value
):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    ready(page, server)
    load_existing(page, server)
    open_system(page, "os1")
    assert page.get_by_role("button", name="连接测试", exact=True).count() == 0
    entry = page.locator("#input-machines-0-systems-0-boot_entry")
    pending = []
    page.route("**/api/systems/boot-entries", lambda route: pending.append(route))
    identify = page.get_by_role("button", name="自动识别", exact=True)
    page.evaluate("""() => Promise.all(document.getAnimations()
        .filter(animation => animation.effect.getTiming().iterations !== Infinity)
        .map(animation => animation.finished.catch(() => {})))""")
    before = boot_control_bounds(page)
    identify.click()
    status = page.locator('.boot-entry-status[data-phase="running"]')
    status.wait_for()
    assert boot_control_bounds(page) == before
    assert identify.is_disabled()
    identify.evaluate("e => e.click()")
    assert len(pending) == 1
    assert (
        status.locator(".status-icon").evaluate("e => getComputedStyle(e).animationName")
        == "status-spin"
    )
    page.evaluate("""() => Promise.all(document.getAnimations()
        .filter(animation => animation.effect.getTiming().iterations !== Infinity)
        .map(animation => animation.finished.catch(() => {})))""")
    input_box, button_box, icon_box = (
        page.locator("#input-machines-0-systems-0-id").bounding_box(),
        identify.bounding_box(),
        status.locator(".status-icon").bounding_box(),
    )
    assert input_box["x"] < button_box["x"] <= icon_box["x"] < button_box["x"] + button_box["width"]
    assert button_box["y"] == pytest.approx(input_box["y"], abs=1)
    assert button_box["y"] <= icon_box["y"] < button_box["y"] + button_box["height"]
    uefi_box = entry.bounding_box()
    grub_box = page.get_by_label("GRUB 启动项", exact=True).bounding_box()
    assert uefi_box["y"] >= input_box["y"] + input_box["height"]
    assert grub_box["y"] >= uefi_box["y"] + uefi_box["height"]
    assert uefi_box["width"] == pytest.approx(
        page.locator(".boot-entry-field").bounding_box()["width"], abs=1
    )
    assert button_box["x"] + button_box["width"] == pytest.approx(
        uefi_box["x"] + uefi_box["width"], abs=1
    )
    assert grub_box["x"] + grub_box["width"] == pytest.approx(
        uefi_box["x"] + uefi_box["width"], abs=1
    )
    entry.fill(value)
    response = pending[0].fetch()
    pending[0].fulfill(response=response)
    status = page.locator('.boot-entry-status[data-phase="success"]')
    status.wait_for()
    assert boot_control_bounds(page) == before
    assert status.locator(".status-icon svg[aria-hidden=true]").count() == 1
    assert status.evaluate("e => getComputedStyle(e).color") == "rgb(22, 101, 52)"
    assert entry.evaluate("e => e.tagName") == "SELECT"
    assert entry.input_value() == value
    assert entry.locator("option:enabled").evaluate_all("items => items.map(e => e.value)") == [
        "0001",
        "0002",
    ]
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    entry.select_option("0002")
    open_system(page, "os2")
    assert page.locator(".boot-entry-controls input").count() == 1
    open_system(page, "os1")
    assert entry.evaluate("e => e.tagName") == "SELECT" and entry.input_value() == "0002"
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    systems = yaml.safe_load(page.locator("#yaml-editor").input_value())["machines"][0]["systems"]
    assert len(systems) == 2 and systems[0]["boot_entry"] == "0002"
    assert (
        yaml.safe_load(server.existing.read_text())["machines"][0]["systems"][0]["boot_entry"]
        == "0001"
    )


@pytest.mark.parametrize(
    ("width", "text_size"), [(1440, 100), (390, 100), (320, 100), (1440, 200), (390, 200)]
)
def test_long_boot_entry_label_keeps_select_size(browser_page, ui_server, width, text_size):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    page.emulate_media(reduced_motion="reduce")
    if text_size == 200:

        def apply_text_zoom(route):
            response = route.fetch()
            route.fulfill(response=response, body=response.text() + "\nhtml { font-size: 200%; }")

        page.route("**/static/style.css", apply_text_zoom)
    ready(page, server, startup_path=server.existing)
    open_system(page, "os1")
    label = "UEFI PXEv6 (MAC:001122334455) " + "Pci(0x0,0x0)/" * 16
    page.route(
        "**/api/systems/boot-entries",
        lambda route: route.fulfill(
            json={
                "status": "completed",
                "result": {
                    "entries": [
                        {"id": "0001", "label": "Linux", "active": True},
                        {"id": "0002", "label": label, "active": True},
                    ]
                },
            }
        ),
    )
    identify = page.get_by_role("button", name="自动识别", exact=True)
    identify.click()
    entry = page.get_by_role("combobox", name="UEFI 启动项")
    expect(entry).to_have_value("0001")
    short_box = entry.bounding_box()
    button_box = identify.bounding_box()
    short_scroll_width = entry.evaluate("el => el.scrollWidth")
    entry.click()
    menu = page.get_by_role("listbox", name="UEFI 启动项")
    option = (menu if menu.is_visible() else entry).get_by_role(
        "option", name=f"Boot0002 · {label}", exact=True
    )
    expect(option).to_be_visible()
    option.click()
    expect(entry).to_have_value("0002")
    long_box = entry.bounding_box()
    assert long_box["width"] == short_box["width"]
    assert long_box["height"] == short_box["height"]
    assert identify.bounding_box() == button_box
    assert entry.evaluate("el => el.scrollWidth") == short_scroll_width
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize("failure", ["network", "request", "operation", "empty"])
def test_boot_entry_identification_failure_preserves_input_and_allows_retry(
    browser_page, ui_server, failure
):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": 390, "height": 1000})
    ready(page, server)
    load_existing(page, server)
    open_system(page, "os1")
    entry = page.locator("#input-machines-0-systems-0-boot_entry")
    entry.fill("00AB")
    message = "启动项读取失败：" + "x" * 180

    def fail(route):
        if failure == "network":
            route.abort()
        elif failure == "request":
            route.fulfill(status=422, json={"detail": message})
        elif failure == "operation":
            route.fulfill(json={"status": "failed", "error": message})
        else:
            route.fulfill(json={"status": "completed", "result": {"entries": []}})

    page.route("**/api/systems/boot-entries", fail)
    identify = page.get_by_role("button", name="自动识别", exact=True)
    identify.click()
    status = page.locator('.boot-entry-status[data-phase="error"]')
    status.wait_for()
    assert status.locator(".status-icon svg[aria-hidden=true]").count() == 1
    assert status.evaluate("e => getComputedStyle(e).color") == "rgb(180, 35, 24)"
    assert page.locator(".boot-entry-feedback").text_content()
    assert entry.evaluate("e => e.tagName") == "INPUT" and entry.input_value() == "00AB"
    assert not identify.is_disabled()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.unroute("**/api/systems/boot-entries", fail)
    identify.click()
    page.locator('.boot-entry-status[data-phase="running"]').wait_for()
    assert page.locator(".boot-entry-status .status-message").count() == 0
    page.locator('.boot-entry-status[data-phase="success"]').wait_for()
    assert entry.evaluate("e => e.tagName") == "SELECT" and entry.input_value() == "00AB"
    page.route("**/api/systems/boot-entries", fail)
    identify.click()
    page.locator('.boot-entry-status[data-phase="error"]').wait_for()
    assert entry.evaluate("e => e.tagName") == "SELECT" and entry.input_value() == "00AB"


@pytest.mark.parametrize("width", [1440, 390])
@pytest.mark.parametrize("boot_entry", ["", "0002"])
def test_grub_auto_default_manual_selection_and_clear(browser_page, ui_server, width, boot_entry):
    page, server = browser_page, ui_server
    document = yaml.safe_load(server.existing.read_text())
    del document["machines"][0]["systems"][0]["grub_entry"]
    document["machines"][0]["systems"][0]["boot_entry"] = boot_entry
    server.existing.write_text(yaml.safe_dump(document))
    ready(page, server)
    page.set_viewport_size({"width": width, "height": 1000})
    load_existing(page, server)
    open_system(page, "os1")
    match = "**/api/systems/boot-entries"
    result = {
        "entries": [
            {"id": "0001", "label": "Shared GRUB", "active": True},
            {"id": "0002", "label": "Other UEFI entry", "active": True},
        ],
        "grub": {
            "boot_entry": "0001",
            "default_entry": "linux-default",
            "entries": [
                {"id": "linux-default", "label": "Linux", "selectable": True},
                {"id": "advanced>linux-old", "label": "高级选项 › 旧内核", "selectable": True},
                {"id": "firmware", "label": "Firmware", "selectable": False},
            ],
            "error": None,
        },
    }

    def identify(route):
        assert "boot_entry" not in route.request.post_data_json
        route.fulfill(json={"status": "completed", "result": result})

    page.route(match, identify)
    detect = page.get_by_role("button", name="自动识别", exact=True)
    grub = page.get_by_label("GRUB 启动项", exact=True)
    detect.click()
    page.locator('.boot-entry-status[data-phase="success"]').wait_for()
    uefi = page.locator("#input-machines-0-systems-0-boot_entry")
    assert uefi.input_value() == boot_entry
    assert grub.input_value() == ""
    assert grub.evaluate("e => e.tagName") == "INPUT"
    assert "进入目标系统后使用 grubby 校验" in page.locator(".boot-entry-feedback").text_content()
    uefi.select_option("0001")
    detect.click()
    page.locator('.boot-entry-status[data-phase="success"]').wait_for()
    assert grub.input_value() == "linux-default"
    assert grub.locator("option[value=firmware]").is_disabled()
    uefi.select_option("0002")
    assert grub.input_value() == "linux-default"
    assert grub.evaluate("e => e.tagName") == "INPUT"
    uefi.select_option("0001")
    grub.select_option("advanced>linux-old")
    detect.click()
    page.locator('.boot-entry-status[data-phase="success"]').wait_for()
    assert grub.input_value() == "advanced>linux-old"
    page.get_by_role("button", name="手动编辑 GRUB 启动项", exact=True).click()
    grub.fill("advanced>linux-custom")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    config = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert config["machines"][0]["systems"][0]["grub_entry"] == "advanced>linux-custom"
    set_editor_mode(page, "form")
    open_system(page, "os1")
    detect.click()
    page.locator('.boot-entry-status[data-phase="success"]').wait_for()
    assert grub.input_value() == "advanced>linux-custom"
    grub.select_option("")
    detect.click()
    page.locator('.boot-entry-status[data-phase="success"]').wait_for()
    assert grub.input_value() == ""
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    config = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert config["machines"][0]["systems"][0]["grub_entry"] is None


@pytest.mark.parametrize("fallback", [False, True])
@pytest.mark.parametrize("width,text_size", [(1440, 100), (390, 100), (320, 100), (1440, 200)])
def test_grub_menu_fits_long_entries_after_identification(
    browser_page, ui_server, fallback, width, text_size
):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    page.emulate_media(reduced_motion="reduce")
    page.set_viewport_size({"width": width, "height": 1000})
    if fallback:
        page.add_init_script("""const supports = CSS.supports.bind(CSS);
            CSS.supports = (...args) => args[0] !== 'appearance: base-select' && supports(...args);
        """)

        def disable_native_picker(route):
            response = route.fetch()
            route.fulfill(
                response=response,
                body=response.text().replace(
                    "@supports (appearance: base-select)", "@supports (appearance: unsupported)"
                ),
            )

        page.route("**/static/style.css", disable_native_picker)
    document = yaml.safe_load(server.existing.read_text())
    document["machines"][0]["systems"][0]["grub_entry"] = None
    server.existing.write_text(yaml.safe_dump(document))
    ready(page, server)
    load_existing(page, server)
    open_system(page, "os1")
    page.evaluate("size => document.documentElement.style.fontSize = size + '%'", text_size)
    entries = [
        {
            "id": f"linux-{index}",
            "label": f"ScaleOS (6.6.145-scaleos-kernel-with-a-long-benchmark-variant-{index})",
            "selectable": index != 21,
        }
        for index in range(22)
    ]
    page.route(
        "**/api/systems/boot-entries",
        lambda route: route.fulfill(
            json={
                "status": "completed",
                "result": {
                    "entries": [{"id": "0001", "label": "Linux", "active": True}],
                    "grub": {
                        "boot_entry": "0001",
                        "default_entry": None,
                        "entries": entries,
                        "error": None,
                    },
                },
            }
        ),
    )

    before = boot_control_bounds(page)
    assert page.locator(".grub-entry-field .link-button").count() == 0
    page.get_by_role("button", name="自动识别", exact=True).click()
    page.locator('.boot-entry-status[data-phase="success"]').wait_for()
    grub = page.get_by_role("combobox", name="GRUB 启动项", exact=True)
    expect(grub).to_have_value("")
    assert boot_control_bounds(page) == before
    manual = page.get_by_role("button", name="手动编辑 GRUB 启动项", exact=True)
    controls = page.locator(".grub-entry-field .input-controls")
    bounds, action = controls.bounding_box(), manual.bounding_box()
    assert (
        bounds["x"] <= action["x"] < action["x"] + action["width"] <= bounds["x"] + bounds["width"]
    )
    original_width = grub.bounding_box()["width"]
    options = (
        page.get_by_role("listbox", name="GRUB 启动项", exact=True).get_by_role("option")
        if fallback
        else grub.locator("option")
    )
    grub.click()
    expect(options.first).to_be_visible()
    assert options.count() == 23
    if width == 1440:
        assert options.evaluate_all("""options => options.every(option => {
            const text = new Range();
            text.selectNodeContents(option);
            return text.getClientRects().length === 1;
        })""")
    assert options.first.evaluate("""el => {
        const style = getComputedStyle(el);
        return el.getBoundingClientRect().height <= Math.max(parseFloat(style.minHeight),
            parseFloat(style.lineHeight) + parseFloat(style.paddingTop) +
            parseFloat(style.paddingBottom));
    }""")
    assert options.evaluate_all("""options => options.every(option => {
        const bounds = option.getBoundingClientRect();
        const text = new Range();
        text.selectNodeContents(option);
        return option.scrollWidth <= option.clientWidth && bounds.left >= 0 &&
            bounds.right <= document.documentElement.clientWidth &&
            [...text.getClientRects()].every(rect =>
                rect.left >= bounds.left && rect.right <= bounds.right);
    })""")
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        page.evaluate("""() => Promise.all(document.getAnimations()
            .filter(animation => animation.effect.getTiming().iterations !== Infinity)
            .map(animation => animation.finished.catch(() => {})))""")
        page.screenshot(
            path=Path(output) / f"grub-menu-{width}-{text_size}-{fallback}.png",
            animations="disabled",
        )
    page.keyboard.press("ArrowDown")
    page.keyboard.press("Enter")
    expect(grub).to_have_value("linux-0")
    assert grub.bounding_box()["width"] == pytest.approx(original_width, abs=1)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    grub.press("Space")
    expect(options.first).to_be_visible()
    page.keyboard.press("Escape")
    expect(options.first).to_be_hidden()
    expect(grub).to_be_focused()
    expect(grub).to_have_value("linux-0")
    manual.click()
    grub_input = page.locator("#input-machines-0-systems-0-grub_entry")
    expect(grub_input).to_be_focused()
    grub_input.fill("custom>kernel")
    assert boot_control_bounds(page) == before
    page.get_by_role("button", name="选择已识别的 GRUB 启动项", exact=True).click()
    expect(grub).to_have_value("custom>kernel")
    page.get_by_role("button", name="手动编辑 UEFI 启动项", exact=True).click()
    uefi = page.locator("#input-machines-0-systems-0-boot_entry")
    expect(uefi).to_be_focused()
    uefi.fill("00AB")
    assert boot_control_bounds(page) == before
    page.get_by_role("button", name="选择已识别的 UEFI 启动项", exact=True).click()
    expect(uefi).to_have_value("00AB")
    assert boot_control_bounds(page) == before
    assert page.locator(".grub-entry-field .link-button").count() == 0


@pytest.mark.parametrize("old_failure", [False, True])
def test_boot_entry_identification_uses_overrides_and_ignores_outdated_results(
    browser_page, ui_server, old_failure
):
    page, server = browser_page, ui_server
    ready(page, server)
    load_existing(page, server)
    open_system(page, "os1")
    page.get_by_label("单独设置此系统的连接地址或用户名", exact=True).check()
    host = page.locator("#input-machines-0-systems-0-ssh-host")
    host.fill("old-host")
    entry = page.locator("#input-machines-0-systems-0-boot_entry")
    entry.fill("00AB")
    pending = []
    page.route("**/api/systems/boot-entries", lambda route: pending.append(route))
    identify = page.get_by_role("button", name="自动识别", exact=True)
    identify.click()
    page.locator('.boot-entry-status[data-phase="running"]').wait_for()
    assert pending[0].request.post_data_json["ssh"]["host"] == "old-host"
    host.fill("new-host")
    page.locator('.boot-entry-status[data-phase="stale"]').wait_for()
    assert not identify.is_disabled()
    identify.click()
    page.locator('.boot-entry-status[data-phase="running"]').wait_for()
    assert pending[1].request.post_data_json["ssh"]["host"] == "new-host"
    pending[1].fulfill(
        json={
            "status": "completed",
            "result": {"entries": [{"id": "0002", "label": "New Linux", "active": True}]},
        }
    )
    page.locator('.boot-entry-status[data-phase="success"]').wait_for()
    older = (
        {"status": "failed", "error": "旧连接失败"}
        if old_failure
        else {
            "status": "completed",
            "result": {"entries": [{"id": "0001", "label": "Old Linux", "active": True}]},
        }
    )
    with page.expect_response("**/api/systems/boot-entries"):
        pending[0].fulfill(json=older)
    page.wait_for_timeout(50)
    assert entry.locator("option:enabled").evaluate_all("items => items.map(e => e.value)") == [
        "0002"
    ]
    host.fill("third-host")
    page.locator('.boot-entry-status[data-phase="stale"]').wait_for()
    assert entry.evaluate("e => e.tagName") == "INPUT" and entry.input_value() == "00AB"


@pytest.mark.parametrize("width", [1440, 768, 390, 320])
def test_step_actions_share_navigation_through_review(browser_page, ui_server, width):
    page = browser_page
    page.set_viewport_size({"width": width, "height": 640})
    ready(page, ui_server)
    load_existing(page, ui_server)
    nav = page.locator("#wizard-steps")
    group = nav.get_by_role("group", name="步骤操作")
    assert page.locator(".topbar #primary-action, .action-bar").count() == 0

    open_step(page, "选择系统")
    page.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)")
    reveal_steps(page)
    nav.evaluate("el => Promise.all(el.getAnimations().map(animation => animation.finished))")
    back = group.get_by_role("button", name="上一步", exact=True).bounding_box()
    next_button = group.get_by_role("button", name="下一步", exact=True)
    next_step = next_button.bounding_box()
    nav_box = nav.bounding_box()
    assert back["y"] == next_step["y"]
    assert back["x"] + back["width"] <= next_step["x"]
    assert next_step["x"] + next_step["width"] <= nav_box["x"] + nav_box["width"]
    assert next_step["height"] >= 44
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    page.mouse.move(0, 0)
    assert next_button.evaluate(
        "button => getComputedStyle(button).backgroundImage.startsWith('linear-gradient')"
    )
    next_button.hover()
    assert next_button.evaluate("button => getComputedStyle(button).backgroundImage") == "none"

    open_step(page, "检查运行")
    click_primary(page)
    page.wait_for_function(
        "() => document.querySelector('#primary-action').textContent.includes('开始测试')"
    )
    reveal_steps(page)
    assert group.get_by_role("button", name="开始测试", exact=True).is_visible()


@pytest.mark.parametrize("width", [1440, 1024])
def test_desktop_step_sidebar_stays_aligned_when_returning_from_bottom(
    browser_page, ui_server, width
):
    page = browser_page
    page.set_viewport_size({"width": width, "height": 720})
    ready(page, ui_server, startup_path=ui_server.existing)
    open_step(page, "设置测试")

    sidebar = page.get_by_role("navigation", name="配置步骤")
    top = sidebar.bounding_box()["y"]
    page.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)")
    assert page.evaluate("scrollY") > 0
    bottom = sidebar.bounding_box()["y"]
    open_step(page, "连接机器")
    assert page.evaluate("scrollY") == 0
    assert bottom == pytest.approx(top, abs=1)
    assert sidebar.bounding_box()["y"] == pytest.approx(bottom, abs=1)


@pytest.mark.parametrize("width", [1440, 1101, 1100, 768, 700, 390, 320])
def test_steps_beside_form_or_in_mobile_picker(browser_page, ui_server, width):
    page = browser_page
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, ui_server, startup_path=ui_server.existing)
    picker = page.locator(".topbar #step-picker")
    navigation = page.locator("#wizard-steps")
    assert picker.is_visible() == (width < 768)
    for index in range(5):
        reveal_steps(page)
        navigation.evaluate(
            "el => Promise.all(el.getAnimations().map(animation => animation.finished))"
        )
        nav_box = navigation.bounding_box()
        nav_step = navigation.locator(".wizard-step").nth(index)
        assert nav_step.bounding_box()["height"] >= 44
        if width < 768:
            picker_box = picker.bounding_box()
            assert nav_box["y"] > picker_box["y"] + picker_box["height"]
            assert (
                picker_box["x"] + picker_box["width"]
                <= page.locator("#file-menu summary").bounding_box()["x"]
            )
            assert nav_box["x"] >= 0 and nav_box["x"] + nav_box["width"] <= width
        else:
            form = page.locator("#config-body").bounding_box()
            assert nav_box["x"] + nav_box["width"] <= form["x"]
            assert nav_box["y"] == pytest.approx(form["y"], abs=1)
        nav_step.click()
        assert navigation.locator(".wizard-step[aria-current=step]").count() == 1
        assert navigation.is_visible() == (width >= 768)
        assert picker.get_attribute("aria-expanded") == "false"
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    set_editor_mode(page, "yaml")
    assert navigation.is_hidden()
    assert picker.is_hidden()
    assert page.locator("#prev-step").is_hidden()
    assert (
        page.locator("#yaml-panel .yaml-help")
        .get_by_role("button", name="检查配置", exact=True)
        .is_visible()
    )
    page.locator("#tab-runs").click()
    assert page.locator("#primary-action").is_hidden()


def test_save_draft_shortcut_while_editing(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server)
    host = page.locator("#input-machines-0-ssh-host")
    host.fill("updated.example")
    host.press("Control+s")
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    assert host.evaluate("e => e === document.activeElement")
    document = yaml.safe_load((server.root / "autobench.yaml").read_text())
    assert document["machines"][0]["ssh"]["host"] == "updated.example"


@pytest.mark.parametrize("width", [1440, 768])
def test_step_keyboard_focus_survives_render(browser_page, ui_server, width):
    page = browser_page
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, ui_server, startup_path=ui_server.existing)
    step = page.locator(".wizard-step").nth(3)
    step.focus()
    page.keyboard.press("Space")
    assert page.locator(".wizard-step[aria-current=step]").get_attribute("id") == "wizard-step-3"
    assert page.evaluate("document.activeElement.id") == "wizard-step-3"
    page.keyboard.press("Tab")
    assert page.evaluate("document.activeElement.id") == "wizard-step-4"
    page.keyboard.press("Enter")
    assert page.evaluate("document.activeElement.id") == "wizard-step-4"
    assert page.locator(".wizard-step[aria-current=step]").get_attribute("id") == "wizard-step-4"
    page.locator("#prev-step").focus()
    page.keyboard.press("Enter")
    assert page.locator("#config-body h2").first.evaluate("e => e === document.activeElement")
    assert "运行设置" in page.locator(".wizard-step[aria-current=step]").text_content()


def test_step_picker_supports_keyboard_and_restores_focus(browser_page, ui_server):
    page = browser_page
    page.set_viewport_size({"width": 390, "height": 844})
    ready(page, ui_server, startup_path=ui_server.existing)
    picker = page.get_by_role("button", name="配置步骤 1/5 · 连接机器", exact=True)
    picker.press("Enter")
    assert page.evaluate("document.activeElement.id") == "wizard-step-0"
    page.keyboard.press("Escape")
    assert picker.get_attribute("aria-expanded") == "false"
    assert page.evaluate("document.activeElement.id") == "step-picker"
    picker.press("Space")
    page.keyboard.press("Tab")
    assert page.evaluate("document.activeElement.id") == "wizard-step-1"
    page.keyboard.press("Enter")
    assert page.evaluate("document.activeElement.id") == "step-picker"
    assert page.locator("#wizard-steps").is_hidden()
    assert page.get_by_role("button", name="配置步骤 2/5 · 选择系统", exact=True).is_visible()
    reveal_steps(page)
    page.locator("#prev-step").press("Enter")
    assert page.locator("#wizard-steps").is_hidden()
    assert page.get_by_role("button", name="配置步骤 1/5 · 连接机器", exact=True).is_visible()


@pytest.mark.parametrize("width", [1440, 768, 390])
def test_five_steps_preserve_existing_config_and_fit_viewport(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    original = server.existing.read_text()
    ready(page, server)
    load_existing(page, server)
    steps = ["连接机器", "选择系统", "设置测试", "运行设置", "检查运行"]
    assert page.locator("#workbench-switch").count() == 0
    assert page.locator("#mode-toggle").get_attribute("aria-checked") == "false"
    assert page.locator(".wizard-step").count() == 5
    for index, name in enumerate(steps):
        open_step(page, name)
        assert (
            page.locator(".wizard-step[aria-current=step]").text_content() == str(index + 1) + name
        )
        assert page.locator("#config-plan").is_visible() == (index < 4)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert (page.locator("#prev-step").get_attribute("hidden") is None) == (index > 0)
        assert page.locator("#primary-action").text_content().strip() == (
            "下一步" if index < 4 else "检查配置"
        )
        if name == "设置测试":
            assert page.locator("#input-policy-output_dir").count() == 0
        if name == "运行设置":
            page.get_by_text("高级调度设置", exact=True).click()
            assert page.locator("#input-policy-output_dir").is_visible()
            page.locator("#input-version").wait_for(state="visible")
    save_draft(page)
    page.wait_for_function(
        "() => !document.querySelector('#secondary-action').classList.contains('busy')"
    )
    assert server.existing.read_text() == original
    page.reload()
    page.locator("#config-body table").wait_for()
    assert page.locator(".wizard-step[aria-current=step]").text_content() == "5检查运行"
    assert page.locator(".wizard-step").count() == 5


@pytest.mark.parametrize("width", [1920, 1440, 1280, 1279, 1024, 768])
def test_plan_aligns_with_each_wizard_card(browser_page, ui_server, width):
    page = browser_page
    page.emulate_media(reduced_motion="reduce")
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, ui_server, startup_path=ui_server.existing)
    card = page.locator("#config-step-content > .panel, .system-content > .panel")
    plan = page.locator("#config-plan")

    def assert_plan_alignment():
        card_box = card.bounding_box()
        plan_box = plan.bounding_box()
        if width >= 1280:
            assert plan_box["y"] == pytest.approx(card_box["y"], abs=1)
            assert plan_box["x"] > card_box["x"] + card_box["width"]
        else:
            assert plan_box["x"] == pytest.approx(card_box["x"], abs=1)
            assert plan_box["y"] >= card_box["y"] + card_box["height"]

    assert_plan_alignment()
    open_step(page, "选择系统")
    assert_plan_alignment()
    page.get_by_role("button", name="编辑系统配置 os1", exact=True).click()
    assert_plan_alignment()
    for step in ["设置测试", "运行设置"]:
        open_step(page, step)
        assert_plan_alignment()

    open_step(page, "连接机器")
    for _ in range(2):
        page.get_by_role("button", name="添加机器", exact=True).click()
    assert_plan_alignment()


@pytest.mark.parametrize("width", [851, 320])
def test_picker_tiles_fit_names_without_overflowing_config(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    document = yaml.safe_load(server.existing.read_text())
    for key in ("machines", "benchmarks"):
        item = document[key][0]
        document[key] = [{**item, "id": name} for name in ("short", "W" * 64)]
    server.existing.write_text(yaml.safe_dump(document))
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server, startup_path=server.existing)
    page.evaluate("document.fonts.ready")

    for step in ("连接机器", "选择系统", "设置测试"):
        open_step(page, step)
        tiles = page.locator(".object-tabs .object-tab")
        short, long = [tile.bounding_box() for tile in tiles.all()]
        form = page.locator("#config-body").bounding_box()
        assert short["width"] < long["width"]
        assert long["x"] + long["width"] <= form["x"] + form["width"]
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize("width", [1440, 768, 390])
def test_machine_drag_and_keyboard_sort_preserve_config(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    ready(page, server)
    load_existing(page, server)
    original_machine = yaml.safe_load(server.existing.read_text())["machines"][0]
    for number in [2, 3]:
        page.get_by_role("button", name="添加机器", exact=True).click()
        page.locator(f"#input-machines-{number - 1}-ssh-host").fill(f"host-{number}")
    tabs = page.locator(".machine-picker .chip-button")
    assert page.locator(".object-controls").count() == 0
    tabs.nth(0).drag_to(tabs.nth(2))
    assert tabs.all_text_contents() == ["server02", "server03", "server01"]
    assert page.locator(".machine-picker .active").text_content() == "server03"
    assert page.locator("#input-machines-1-ssh-host").input_value() == "host-3"
    tabs.nth(2).drag_to(tabs.nth(0))
    assert tabs.all_text_contents() == ["server01", "server02", "server03"]
    tabs.nth(2).drag_to(tabs.nth(0))
    assert tabs.all_text_contents() == ["server03", "server01", "server02"]
    tabs.nth(0).press("Alt+ArrowRight")
    assert tabs.all_text_contents() == ["server01", "server03", "server02"]
    assert tabs.nth(1).evaluate("e => e === document.activeElement")
    assert page.locator(".machine-picker .active").text_content() == "server03"
    assert page.locator("#input-machines-1-ssh-host").input_value() == "host-3"
    tabs.nth(1).press("Alt+ArrowLeft")
    tabs.nth(0).press("Alt+ArrowLeft")  # Moving beyond the first position is a no-op.
    assert tabs.all_text_contents() == ["server03", "server01", "server02"]
    assert page.locator(".dragging, .drop-target").count() == 0
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    saved = yaml.safe_load(server.existing.read_text())
    assert [m["id"] for m in saved["machines"]] == ["server03", "server01", "server02"]
    assert saved["machines"][1] == original_machine
    assert saved["machines"][0]["ssh"]["host"] == "host-3"
    assert saved["machines"][2]["ssh"]["host"] == "host-2"
    page.reload()
    page.wait_for_function(
        "() => document.querySelectorAll('.machine-picker .chip-button').length === 3"
    )
    assert tabs.all_text_contents() == ["server03", "server01", "server02"]
    set_editor_mode(page, "yaml")
    assert yaml.safe_load(page.locator("#yaml-editor").input_value()) == saved


@pytest.mark.parametrize("width", [1440, 768, 390])
def test_machine_drag_across_rows_and_cancel(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    ready(page, server)
    load_existing(page, server)
    for _ in range(13):
        page.get_by_role("button", name="添加机器", exact=True).click()
    tabs = page.locator(".machine-picker .chip-button")
    before = tabs.all_text_contents()
    assert tabs.nth(0).bounding_box()["y"] < tabs.nth(13).bounding_box()["y"]
    tabs.nth(13).drag_to(tabs.nth(0))
    assert tabs.all_text_contents() == [before[-1], *before[:-1]]
    assert page.locator(".machine-picker .active").text_content() == "server14"
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    page.wait_for_function("() => !document.querySelector('#secondary-action').hasAttribute('aria-busy')")
    page.locator("#notice").wait_for(state="hidden")
    before = tabs.all_text_contents()
    tabs.nth(0).hover()
    source = tabs.nth(0).bounding_box()
    page.mouse.move(source["x"] + source["width"] / 2, source["y"] + source["height"] / 2)
    page.mouse.down()
    page.mouse.move(source["x"] + 30, source["y"] + 80, steps=8)
    page.locator(".machine-tab.dragging").wait_for()
    page.mouse.move(5, 5, steps=8)
    page.mouse.up()
    assert tabs.all_text_contents() == before
    assert page.locator(".dragging, .drop-target").count() == 0
    assert page.locator("#save-state").text_content() == "已保存"
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize("selected,removed", [(2, 0), (0, 2), (1, 1), (0, 0), (2, 2)])
def test_machine_tab_delete_preserves_selection(browser_page, ui_server, selected, removed):
    page, server = browser_page, ui_server
    ready(page, server)
    load_existing(page, server)
    for _ in range(2):
        page.get_by_role("button", name="添加机器", exact=True).click()
    tabs = page.locator(".machine-picker .chip-button")
    names = tabs.all_text_contents()
    tabs.nth(selected).click()
    page.locator(f"#input-machines-{selected}-ssh-host").fill("selected-host")
    dialogs = []
    page.on("dialog", lambda dialog: dialogs.append(dialog.type))
    corner = page.get_by_role("button", name=f"删除机器 {names[removed]}", exact=True)
    page.locator(".machine-tab").nth(removed).hover()
    assert corner.evaluate("e => getComputedStyle(e).opacity") == "1"
    corner.click()
    remaining = names[:removed] + names[removed + 1 :]
    expected = names[selected] if selected != removed else remaining[max(0, removed - 1)]
    assert tabs.all_text_contents() == remaining
    assert page.locator(".machine-picker .active").text_content() == expected
    if selected != removed:
        index = remaining.index(expected)
        assert page.locator(f"#input-machines-{index}-ssh-host").input_value() == "selected-host"
    assert dialogs == []
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    saved = yaml.safe_load(server.existing.read_text())
    assert [m["id"] for m in saved["machines"]] == remaining
    page.reload()
    page.wait_for_function(
        "() => document.querySelectorAll('.machine-picker .chip-button').length === 2"
    )
    assert tabs.all_text_contents() == remaining
    assert page.locator(".machine-picker .active").text_content() == expected


@pytest.mark.parametrize("width", [1440, 390])
def test_machine_tab_inline_keyboard_delete_and_empty_state(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    ready(page, server)
    page.get_by_role("button", name="添加机器", exact=True).click()
    corner = page.get_by_role("button", name="删除机器 server01", exact=True)
    page.mouse.move(0, 0)
    first = page.locator(".machine-picker .chip-button").nth(0)
    edit = page.get_by_role("button", name="修改机器标识 server01", exact=True)
    chip_box, edit_box, remove_box = first.bounding_box(), edit.bounding_box(), corner.bounding_box()
    assert chip_box["x"] + chip_box["width"] <= edit_box["x"]
    assert edit_box["x"] + edit_box["width"] <= remove_box["x"]
    assert edit_box["y"] == remove_box["y"]
    assert edit_box["width"] == remove_box["width"]
    assert edit_box["height"] == remove_box["height"]
    corner.hover()
    page.wait_for_function(
        "() => getComputedStyle(document.querySelector('.machine-remove')).backgroundColor === "
        "'rgb(241, 246, 255)'"
    )
    first.focus()
    first.press("Tab")
    assert edit.evaluate("e => e === document.activeElement")
    page.keyboard.press("Tab")
    assert corner.evaluate("e => e === document.activeElement")
    corner.press("Enter")
    assert page.locator(".machine-picker .active").text_content() == "server02"
    page.get_by_role("button", name="删除机器 server02", exact=True).press("Space")
    assert page.locator(".machine-picker .chip-button").count() == 0
    assert page.get_by_text("添加第一台机器", exact=True).is_visible()
    assert page.get_by_role("button", name="添加机器", exact=True).evaluate(
        "e => e === document.activeElement"
    )
    assert page.locator("#wizard-step-1").is_disabled()
    click_primary(page)
    assert page.locator("#wizard-step-0").get_attribute("aria-current") == "step"
    assert page.get_by_role("button", name="机器：请添加至少一台机器。", exact=True).is_visible()
    page.get_by_role("button", name="添加机器", exact=True).click()
    assert page.locator(".machine-picker .active").text_content() == "server01"
    page.get_by_role("button", name="添加机器", exact=True).click()
    set_editor_mode(page, "yaml")
    result = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert [m["id"] for m in result["machines"]] == ["server01", "server02"]
    assert all(m["systems"] == [] for m in result["machines"])


def test_machine_tab_renames_only_target_and_preserves_selection(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server)
    load_existing(page, server)
    page.get_by_role("button", name="添加机器", exact=True).click()
    tabs = page.locator(".machine-picker .chip-button")
    original_width = page.locator(".machine-tab").first.bounding_box()["width"]
    edit = page.get_by_role("button", name="修改机器标识 server01", exact=True)
    page.mouse.move(0, 0)
    assert edit.evaluate("e => getComputedStyle(e).opacity") == "1"
    edit.click()
    dialog = page.get_by_role("dialog", name="修改机器标识")
    value = dialog.get_by_label("机器标识", exact=True)
    assert value.input_value() == "server01"
    assert value.evaluate("e => e === document.activeElement && e.selectionEnd === e.value.length")
    value.fill("server02")
    value.press("Enter")
    assert value.evaluate("e => e.validity.customError")
    value.fill("无效标识")
    value.press("Enter")
    assert value.evaluate("e => e.validity.patternMismatch")
    value.fill("discarded")
    value.press("Escape")
    assert not page.locator("#id-dialog").evaluate("el => el.open")
    assert tabs.all_text_contents() == ["server01", "server02"]
    tabs.first.focus()
    page.keyboard.press("Tab")
    assert edit.evaluate("e => e === document.activeElement")
    edit.press("Enter")
    value.fill("bench-host_01")
    value.press("Enter")
    assert not page.locator("#id-dialog").evaluate("el => el.open")
    assert tabs.all_text_contents() == ["bench-host_01", "server02"]
    assert page.locator(".machine-tab").first.bounding_box()["width"] > original_width
    assert page.locator(".machine-picker .active").text_content() == "server02"
    assert page.get_by_role("button", name="修改机器标识 bench-host_01").evaluate(
        "e => e === document.activeElement"
    )
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    original = server.config.machines[0].model_dump(mode="json")
    saved = yaml.safe_load(server.existing.read_text())
    assert saved["machines"][0] == {**original, "id": "bench-host_01"}
    page.reload()
    tabs.first.wait_for()
    assert tabs.all_text_contents() == ["bench-host_01", "server02"]


def test_system_step_only_selects_existing_machines(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server)
    load_existing(page, server)
    for _ in range(2):
        page.get_by_role("button", name="添加机器", exact=True).click()
    for index in (1, 2):
        page.locator(".machine-picker .chip-button").nth(index).click()
        page.locator(f"#input-machines-{index}-ssh-host").fill("localhost")
        page.locator(f"#input-machines-{index}-ssh-username").fill("bench")
    tabs = page.locator(".machine-picker .chip-button")
    tabs.nth(2).press("Alt+ArrowLeft")
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    original = server.existing.read_text()
    database_icon = tabs.first.locator(".icon").first
    icon_size = "icon => [icon.clientWidth, icon.clientHeight]"
    connection_size = database_icon.evaluate(icon_size)
    machine_tiles = page.locator(".machine-picker .machine-tab")
    tile_frames = """tiles => tiles.map(tile => {
        const { width, height } = tile.getBoundingClientRect();
        const { borderRadius, borderWidth } = getComputedStyle(tile);
        return [width, height, borderRadius, borderWidth];
    })"""
    connection_frames = machine_tiles.evaluate_all(tile_frames)
    open_step(page, "选择系统")
    assert database_icon.evaluate(icon_size) == connection_size
    for system_frame, connection_frame in zip(
        machine_tiles.evaluate_all(tile_frames), connection_frames, strict=True
    ):
        assert system_frame[0] < connection_frame[0]
        assert system_frame[1:] == connection_frame[1:]
    assert tabs.all_text_contents() == ["server01", "server03", "server02"]
    assert page.get_by_role("button", name="添加机器", exact=True).count() == 0
    assert page.get_by_role("button", name="上移机器", exact=True).count() == 0
    assert page.get_by_role("button", name="下移机器", exact=True).count() == 0
    assert page.get_by_role("button", name="移除此机器", exact=True).count() == 0
    assert page.locator(".machine-picker :is(.object-tab-action, [draggable=true])").count() == 0
    tabs.nth(0).hover()
    tabs.nth(0).click()
    assert page.locator(".machine-picker .active").text_content() == "server01"
    assert page.locator(".system-item").count() == 2
    tabs.nth(0).press("Alt+ArrowRight")
    tabs.nth(2).press("Alt+ArrowLeft")
    tabs.nth(0).drag_to(tabs.nth(2))
    assert tabs.all_text_contents() == ["server01", "server03", "server02"]
    assert page.locator("#save-state").text_content() == "已保存"
    tabs.nth(2).click()
    assert page.locator(".machine-picker .active").text_content() == "server02"
    assert page.locator(".system-item").count() == 0
    assert server.existing.read_text() == original
    open_step(page, "连接机器")
    assert page.get_by_role("button", name="添加机器", exact=True).is_visible()
    assert page.locator(".machine-remove").count() == 3


def load_benchmark_picker(page, server, count=3):
    ready(page, server)
    load_existing(page, server)
    set_editor_mode(page, "yaml")
    editor = page.locator("#yaml-editor")
    document = yaml.safe_load(editor.input_value())
    items = [
        {
            "id": f"unixbench{i:02}",
            "type": "unixbench",
            "source_archive": f"archive-{i}.tar.gz",
            "repetitions": i,
            "make_args": [f"-j{i}"],
            "env": {"CASE": f"case-{i}"},
            "tests": ["dhry2reg"],
        }
        for i in range(1, count + 1)
    ]
    document["benchmarks"] = items
    editor.fill(yaml.safe_dump(document))
    set_editor_mode(page, "form")
    open_step(page, "设置测试")
    return items


def test_benchmark_tab_renames_without_changing_selection(browser_page, ui_server):
    page, server = browser_page, ui_server
    original = load_benchmark_picker(page, server)
    last_tab = page.locator(".benchmark-tab").last
    original_width = last_tab.bounding_box()["width"]
    page.get_by_role("button", name="修改测试标识 unixbench01", exact=True).click()
    dialog = page.get_by_role("dialog", name="修改测试标识")
    value = dialog.get_by_label("测试标识", exact=True)
    value.fill("unixbench-new")
    dialog.get_by_role("button", name="取消", exact=True).click()
    assert page.locator(".benchmark-picker .chip-button").first.text_content() == "unixbench01"
    page.get_by_role("button", name="修改测试标识 unixbench03", exact=True).click()
    value.fill("unixbench-new")
    dialog.get_by_role("button", name="确定", exact=True).click()
    assert last_tab.bounding_box()["width"] > original_width
    assert page.locator(".benchmark-picker .active").text_content() == "unixbench01"
    set_editor_mode(page, "yaml")
    saved = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert saved["benchmarks"] == [*original[:2], {**original[2], "id": "unixbench-new"}]


@pytest.mark.parametrize("width", [1440, 768, 390])
def test_benchmark_drag_and_keyboard_sort_preserve_config(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    original = load_benchmark_picker(page, server)
    tabs = page.locator(".benchmark-picker .chip-button")
    assert page.get_by_role("button", name="上移测试", exact=True).count() == 0
    assert page.get_by_role("button", name="下移测试", exact=True).count() == 0
    assert page.get_by_role("button", name="移除此测试", exact=True).count() == 0
    tabs.nth(2).click()
    tabs.nth(0).drag_to(tabs.nth(2))
    assert tabs.all_text_contents() == ["unixbench02", "unixbench03", "unixbench01"]
    assert page.locator(".benchmark-picker .active").text_content() == "unixbench03"
    assert page.locator("#input-benchmarks-1-source_archive").input_value() == "archive-3.tar.gz"
    tabs.nth(2).drag_to(tabs.nth(0))
    assert tabs.all_text_contents() == ["unixbench01", "unixbench02", "unixbench03"]
    tabs.nth(2).drag_to(tabs.nth(0))
    tabs.nth(0).press("Alt+ArrowRight")
    assert tabs.all_text_contents() == ["unixbench01", "unixbench03", "unixbench02"]
    assert tabs.nth(1).evaluate("e => e === document.activeElement")
    assert page.locator(".benchmark-picker .active").text_content() == "unixbench03"
    tabs.nth(1).press("Alt+ArrowLeft")
    tabs.nth(0).press("Alt+ArrowLeft")
    assert tabs.all_text_contents() == ["unixbench03", "unixbench01", "unixbench02"]
    assert page.locator(".dragging, .drop-target").count() == 0
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    saved = yaml.safe_load(server.existing.read_text())
    assert saved["benchmarks"] == [original[2], original[0], original[1]]
    page.reload()
    tabs.first.wait_for()
    assert tabs.all_text_contents() == ["unixbench03", "unixbench01", "unixbench02"]
    set_editor_mode(page, "yaml")
    assert yaml.safe_load(page.locator("#yaml-editor").input_value()) == saved


@pytest.mark.parametrize("width", [1440, 768, 390])
def test_benchmark_drag_across_rows_and_cancel(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    original = load_benchmark_picker(page, server, count=14)
    tabs = page.locator(".benchmark-picker .chip-button")
    tabs.nth(13).click()
    assert tabs.nth(0).bounding_box()["y"] < tabs.nth(13).bounding_box()["y"]
    tabs.nth(13).drag_to(tabs.nth(0))
    assert tabs.all_text_contents() == [original[-1]["id"], *[b["id"] for b in original[:-1]]]
    assert page.locator(".benchmark-picker .active").text_content() == "unixbench14"
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    page.wait_for_function("() => !document.querySelector('#secondary-action').hasAttribute('aria-busy')")
    page.locator("#notice").wait_for(state="hidden")
    before = tabs.all_text_contents()
    tabs.nth(0).hover()
    source = tabs.nth(0).bounding_box()
    page.mouse.move(source["x"] + source["width"] / 2, source["y"] + source["height"] / 2)
    page.mouse.down()
    page.mouse.move(source["x"] + 30, source["y"] + 80, steps=8)
    page.locator(".benchmark-tab.dragging").wait_for()
    page.mouse.move(5, 5, steps=8)
    page.mouse.up()
    tabs.nth(0).press("Alt+ArrowLeft")
    tabs.nth(13).press("Alt+ArrowRight")
    tabs.nth(0).drag_to(tabs.nth(0))
    assert tabs.all_text_contents() == before
    assert page.locator(".dragging, .drop-target").count() == 0
    assert page.locator("#save-state").text_content() == "已保存"
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize("selected,removed", [(2, 0), (0, 2), (1, 1), (0, 0), (2, 2)])
def test_benchmark_tab_delete_preserves_selection(browser_page, ui_server, selected, removed):
    page, server = browser_page, ui_server
    original = load_benchmark_picker(page, server)
    tabs = page.locator(".benchmark-picker .chip-button")
    tabs.nth(selected).click()
    dialogs = []
    page.on("dialog", lambda dialog: dialogs.append(dialog.type))
    page.get_by_role("button", name=f"删除测试 {original[removed]['id']}", exact=True).click()
    remaining = original[:removed] + original[removed + 1 :]
    expected = original[selected] if selected != removed else remaining[max(0, removed - 1)]
    assert tabs.all_text_contents() == [b["id"] for b in remaining]
    assert page.locator(".benchmark-picker .active").text_content() == expected["id"]
    index = remaining.index(expected)
    assert (
        page.locator(f"#input-benchmarks-{index}-source_archive").input_value()
        == expected["source_archive"]
    )
    assert tabs.nth(index).evaluate("e => e === document.activeElement")
    assert dialogs == []
    save_draft(page)
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    saved = yaml.safe_load(server.existing.read_text())
    assert saved["benchmarks"] == remaining
    page.reload()
    tabs.first.wait_for()
    assert tabs.all_text_contents() == [b["id"] for b in remaining]
    assert page.locator(".benchmark-picker .active").text_content() == expected["id"]


def test_benchmark_tab_inline_keyboard_delete_and_empty_state(browser_page, ui_server):
    page, server = browser_page, ui_server
    load_benchmark_picker(page, server, count=2)
    tabs = page.locator(".benchmark-picker .chip-button")
    tabs.nth(1).click()
    page.mouse.move(0, 0)
    first = tabs.first
    edit = page.get_by_role("button", name="修改测试标识 unixbench01", exact=True)
    remove = page.get_by_role("button", name="删除测试 unixbench01", exact=True)
    chip_box, edit_box, remove_box = first.bounding_box(), edit.bounding_box(), remove.bounding_box()
    assert chip_box["x"] + chip_box["width"] <= edit_box["x"]
    assert edit_box["x"] + edit_box["width"] <= remove_box["x"]
    assert edit_box["y"] == remove_box["y"]
    assert remove.evaluate("e => getComputedStyle(e).opacity") == "1"
    first.press("Tab")
    assert edit.evaluate("e => e === document.activeElement")
    page.keyboard.press("Tab")
    assert remove.evaluate("e => e === document.activeElement")
    remove.press("Enter")
    assert page.locator(".benchmark-picker .active").text_content() == "unixbench02"
    assert page.locator("#input-benchmarks-0-source_archive").input_value() == "archive-2.tar.gz"
    page.get_by_role("button", name="删除测试 unixbench02", exact=True).press("Space")
    assert tabs.count() == 0
    assert page.locator(".benchmark-remove").count() == 0
    assert page.get_by_role("button", name="添加测试", exact=True).evaluate(
        "e => e === document.activeElement"
    )
    assert page.get_by_text("尚未添加测试", exact=True).is_visible()
    click_primary(page)
    assert page.get_by_role("button", name="测试：请添加至少一项测试。", exact=True).is_visible()
    page.get_by_role("button", name="添加测试", exact=True).click()
    assert page.locator("#input-benchmarks-0-source_archive").input_value() == ""
    assert page.locator(".benchmark-picker .active").text_content() == "unixbench01"


@pytest.mark.parametrize("field,invalid", [("policy-poll_interval", "-1"), ("version", "2")])
def test_run_settings_error_navigation_and_validation_invalidation(
    browser_page, ui_server, field, invalid
):
    page, server = browser_page, ui_server
    ready(page, server)
    load_existing(page, server)
    open_step(page, "检查运行")
    click_primary(page)
    page.wait_for_function(
        "() => document.querySelector('#primary-action').textContent.includes('开始测试')"
    )
    open_step(page, "运行设置")
    assert page.locator("#primary-action").text_content() == "下一步"
    page.get_by_text("高级调度设置", exact=True).click()
    control = page.locator("#input-" + field)
    original = control.input_value()
    control.fill(invalid)
    assert page.locator("#validation-result").is_hidden()
    click_primary(page)
    assert page.locator("#primary-action").text_content() == "保存并检查"
    click_primary(page)
    page.locator("#config-errors").wait_for()
    page.locator(".error-link").first.click()
    assert page.locator(".wizard-step[aria-current=step]").text_content() == "4运行设置"
    assert control.is_visible()
    assert control.get_attribute("aria-invalid") == "true"
    assert control.evaluate("e => e === document.activeElement")
    control.fill(original)
    click_primary(page)
    click_primary(page)
    page.wait_for_function(
        "() => document.querySelector('#primary-action').textContent.includes('开始测试')"
    )
    assert not server.world.starts


def test_imported_yaml_enters_guided_steps_without_changing_content(browser_page, ui_server):
    page, server = browser_page, ui_server
    ready(page, server, startup_path=server.root / "startup.yaml")
    raw = server.config.model_dump(mode="json")
    raw["machines"][0]["systems"][0]["ssh"] = {"password": None, "client_keys": [], "proxy": None}
    text = "# imported config\n" + yaml.safe_dump(raw)
    page.locator("#file-menu summary").click()
    page.locator("#import").set_input_files(
        {"name": "import.yaml", "mimeType": "text/yaml", "buffer": text.encode()}
    )
    page.get_by_text("已导入 YAML 内容，请确认服务器上的保存位置。", exact=True).wait_for()
    assert page.locator(".wizard-step[aria-current=step]").text_content() == "1连接机器"
    open_step(page, "运行设置")
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    assert page.locator("#yaml-editor").input_value() == text
    set_editor_mode(page, "form")
    assert page.locator(".wizard-step[aria-current=step]").text_content() == "4运行设置"
    save_draft(page)
    page.locator("#save-path").fill(str(server.root / "autobench.yaml"))
    page.locator("#path-confirm").click()
    page.wait_for_function("() => document.querySelector('#save-state').textContent === '已保存'")
    assert (server.root / "autobench.yaml").read_text() == text


@pytest.mark.parametrize("width", [1440, 320])
def test_system_init_commands_roundtrip(browser_page, ui_server, width):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server, server.existing)
    open_system(page, "编辑系统配置 os1")
    command = page.get_by_role("textbox", name="启动后初始化命令")
    expect(command).to_have_value("")
    command.fill('name="测试系统"')
    command.press("End")
    command.press("Enter")
    command.press_sequentially('echo "$name"')
    script = 'name="测试系统"\necho "$name"'
    expect(command).to_have_value(script)
    expect(command).to_be_focused()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.get_by_role("button", name="返回系统列表").click()
    page.get_by_role("button", name="编辑系统配置 os2").click()
    expect(command).to_have_value("")
    command.fill("pwd\nuname -r")
    page.get_by_role("button", name="返回系统列表").click()
    page.get_by_role("button", name="上移系统 os2").click()
    open_step(page, "检查运行")
    expect(page.get_by_text("已配置启动后初始化命令")).to_have_count(2)
    save_draft(page)
    expect(page.locator("#save-state")).to_have_text("已保存")
    systems = yaml.safe_load(server.existing.read_text())["machines"][0]["systems"]
    assert [(s["id"], s["init_command"]) for s in systems] == [
        ("os2", "pwd\nuname -r"),
        ("os1", script),
    ]
    page.reload()
    page.locator(".review-plan-table").wait_for()
    open_system(page, "编辑系统配置 os1")
    expect(command).to_have_value(script)
    command.clear()
    set_editor_mode(page, "yaml")
    systems = yaml.safe_load(page.locator("#yaml-editor").input_value())["machines"][0]["systems"]
    assert systems[1]["init_command"] == ""
    assert not server.world.starts


@pytest.mark.parametrize("width", [1440, 390, 320])
def test_toggle_system_participation(browser_page, ui_server, width):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    raw = server.config.model_dump(mode="json")
    systems = raw["machines"][0]["systems"]
    systems[1].pop("enabled")
    systems[1]["grub_entry"] = "advanced>kernel"
    systems.append({"id": "os3", "boot_entry": "0003"})
    raw["benchmarks"][0]["repetitions"] = 2
    server.existing.write_text(yaml.safe_dump(raw))
    ready(page, server, server.existing)
    open_step(page, "选择系统")
    middle = page.get_by_role("switch", name="os2 参与测试")
    expect(middle).to_be_checked()
    middle.press("Space")
    expect(middle).not_to_be_checked()
    expect(middle).to_be_focused()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    plan = page.locator("#config-plan")
    assert plan.locator(".plan-route li").all_text_contents() == ["os1", "os3"]
    assert plan.locator(".plan-figure strong").text_content() == "4"
    open_step(page, "检查运行")
    assert page.locator(".stat-value strong").all_text_contents() == ["1", "2", "1", "4"]
    scopes = page.locator(".review-scope").all_text_contents()
    assert len(scopes) == 2 and "os1" in scopes[0] and "os3" in scopes[1]
    save_draft(page)
    expect(page.locator("#save-state")).to_have_text("已保存")
    systems[1]["enabled"] = False
    assert yaml.safe_load(server.existing.read_text()) == raw
    page.reload()
    page.locator(".review-plan-table").wait_for()
    open_step(page, "选择系统")
    expect(middle).not_to_be_checked()
    page.get_by_role("switch", name="os1 参与测试").uncheck()
    page.get_by_role("switch", name="os3 参与测试").uncheck()
    click_primary(page)
    expect(page.locator("#config-errors")).to_contain_text("至少启用一个系统")
    page.locator("#config-errors").get_by_role("button").click()
    expect(page.get_by_role("switch", name="os1 参与测试")).to_be_focused()
    middle.check()
    expect(page.locator("#config-errors")).to_be_hidden()
    assert plan.locator(".plan-route li").all_text_contents() == ["os2"]
    assert plan.locator(".plan-figure strong").text_content() == "2"
    open_step(page, "设置测试")


@pytest.mark.parametrize("width", [1440, 390, 320])
def test_guided_system_order_delete_and_readd(browser_page, ui_server, width):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    ready(page, server)
    load_existing(page, server)
    open_step(page, "选择系统")
    second_row = page.locator(".system-item").nth(1)
    actions = second_row.locator(".system-row-actions button")
    assert actions.evaluate_all("buttons => buttons.map(b => b.getAttribute('aria-label'))") == [
        "编辑系统配置 os2", "删除系统 os2", "上移系统 os2", "下移系统 os2"
    ]
    assert actions.evaluate_all("""buttons => buttons.every((button, index) =>
        index === 0 || buttons[index - 1].getBoundingClientRect().right <= button.getBoundingClientRect().left
    )""")
    second_row.get_by_role("button", name="编辑系统配置 os2", exact=True).click()
    assert page.get_by_label("系统标识 *", exact=True).input_value() == "os2"
    page.get_by_role("button", name="返回系统列表", exact=True).click()
    page.get_by_role("button", name="下移系统 os1", exact=True).click()
    assert page.locator(".system-item .object-title").all_text_contents() == ["os2", "os1"]
    page.get_by_role("button", name="上移系统 os1", exact=True).click()
    assert page.locator(".system-item .object-title").all_text_contents() == ["os1", "os2"]
    for _ in range(2):
        item = page.locator(".system-item").first
        item.get_by_role("button", name="删除系统", exact=False).click()
    assert page.get_by_role("heading", name="尚未添加系统", exact=True).is_visible()
    page.get_by_role("button", name="手动添加系统", exact=True).click()
    editor = page.locator(".system-editor")
    assert editor.get_by_role("heading").all_text_contents() == ["基本信息", "配置选项", "环境变量"]
    editor.get_by_role("button", name="添加变量", exact=True).click()
    editor.get_by_role("textbox", name="NEW_VAR的值", exact=True).fill("value")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.get_by_role("button", name="返回系统列表", exact=True).click()
    assert page.get_by_text("待填写启动项", exact=True).is_visible()
    page.locator(".systems-board").get_by_role("button", name="linux01", exact=True).click()
    page.locator("#input-machines-0-systems-0-boot_entry").fill("00AB")
    page.get_by_role("button", name="返回系统列表", exact=True).click()
    assert page.locator(".system-item .object-title").all_text_contents() == ["linux01"]
    assert page.get_by_text("Boot00AB", exact=True).is_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.get_by_role("button", name="编辑系统配置 linux01", exact=True).click()
    page.get_by_label("系统标识 *", exact=True).fill("linux-new")
    page.get_by_role("button", name="返回系统列表", exact=True).click()
    assert page.locator(".system-item .object-title").all_text_contents() == ["linux-new"]
    set_editor_mode(page, "yaml")
    page.locator("#yaml-panel").wait_for()
    data = yaml.safe_load(page.locator("#yaml-editor").input_value())
    assert data["machines"][0]["systems"] == [
        {"id": "linux-new", "boot_entry": "00AB", "env": {"NEW_VAR": "value"}}
    ]


def report_history(server, *, empty=False, parallel_copies=64, extra_copies=()):
    from test_reports import TEST_ORDER, unixbench_text, write_round

    from autobench.storage import Store

    config = server.config.model_copy(deep=True)
    config.benchmarks[0].repetitions = 3
    with_store = Store(config.policy.state_dir)
    run_id = with_store.create(config)
    if not empty:
        root = config.policy.output_dir / run_id
        for system, values in (("os1", (100, 200, 900)), ("os2", (480, 480, 480))):
            for repetition, value in enumerate(values, 1):
                text = ""
                for copies in (1, parallel_copies, *extra_copies):
                    extra = "".join(
                        f"{name}   1.0   10000.0   {value * copies}\n" for name in TEST_ORDER[2:]
                    )
                    text += unixbench_text(
                        value * copies,
                        value * copies / 10,
                        copies,
                        extra=extra,
                        result=value * copies * 2,
                    )
                write_round(root, system, repetition, text, machine="server01")
        for job in with_store.jobs(run_id):
            with_store.update(job["id"], "succeeded", archived=True)
        with_store.set_run_status(run_id, "succeeded")
    with_store.close()
    return run_id


def open_report_history(page, server, run_id):
    page.add_init_script(
        "sessionStorage.setItem('autobench-selection', "
        + json.dumps(json.dumps({"id": run_id, "stateDir": str(server.config.policy.state_dir)}))
        + "); sessionStorage.setItem('autobench-page', 'runs');"
    )
    ready(page, server)
    page.locator("#tab-runs").click()
    page.get_by_role("heading", name="UnixBench 结果报告", exact=True).wait_for()


@pytest.mark.parametrize("width", [1280, 1440, 1920, 390, 320])
def test_report_combines_scores_and_round_counts_for_each_group(browser_page, ui_server, width):
    from test_reports import write_round

    page, server = browser_page, ui_server
    extra = server.config.machines[0].systems[0].model_copy(deep=True)
    extra.id = "system_" + "longname_" * 6
    extra.boot_entry = "0003"
    server.config.machines[0].systems.append(extra)
    run_id = report_history(server, parallel_copies=8, extra_copies=(128, 256))
    write_round(
        server.config.policy.output_dir / run_id, extra.id, 1, "invalid", machine="server01"
    )
    page.set_viewport_size({"width": width, "height": 900})
    open_report_history(page, server, run_id)
    page.locator("#download-report").wait_for()
    summary = page.get_by_role("region", name="比较组对比表，可横向滚动")
    assert summary.get_by_role("columnheader").all_text_contents() == [
        "比较组",
        "1 parallel copy",
        "8 parallel copies",
        "128 parallel copies",
        "计划轮次",
        "已回收",
        "已解析",
        "256 parallel copies",
    ]
    assert page.get_by_role("heading", name="轮次概况", exact=True).count() == 0
    rows = summary.locator("tbody").get_by_role("row")
    assert rows.count() == 3
    assert rows.first.get_by_role("cell").all_text_contents()[1:] == [
        "40.00 (0.00%)",
        "320.00 (0.00%)",
        "5120.00 (0.00%)",
        "3",
        "3",
        "3",
        "10240.00 (0.00%)",
    ]
    assert "有效轮次" not in summary.text_content()
    cells = rows.last.get_by_role("cell")
    assert extra.id in cells.first.text_content()
    assert cells.all_text_contents()[4:7] == ["3", "1", "0"]
    assert rows.last.locator("svg").count() == 0
    detail = page.get_by_role("region", name="测试项对比表，可横向滚动")
    missing_score = detail.get_by_role("cell", name="N/A", exact=True).first
    assert missing_score.is_visible()
    assert missing_score.locator("svg").count() == 0
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if width <= 390:
        assert summary.evaluate("el => el.scrollWidth > el.clientWidth")
        summary.press("ArrowRight")
        page.wait_for_function("el => el.scrollLeft > 0", arg=summary.element_handle())
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        summary.screenshot(path=Path(output) / f"unixbench-total-comparison-{width}.png")


@pytest.mark.parametrize(
    ("width", "text_size"),
    [(1280, 100), (1440, 100), (1920, 100), (390, 100), (320, 100), (1440, 200), (390, 200)],
)
def test_report_copies_menu_displays_full_labels(browser_page, ui_server, width, text_size):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 1000})
    page.emulate_media(reduced_motion="reduce")
    run_id = report_history(server, parallel_copies=128)
    if text_size == 200:

        def apply_text_zoom(route):
            response = route.fetch()
            route.fulfill(response=response, body=response.text() + "\nhtml { font-size: 200%; }")

        page.route("**/static/style.css", apply_text_zoom)
    open_report_history(page, server, run_id)
    copies = page.get_by_role("combobox", name="并发数", exact=True)
    expect(copies).to_have_css("font-size", f"{14 * text_size / 100:g}px")
    summary = page.get_by_role("region", name="比较组对比表，可横向滚动")
    assert summary.get_by_role("columnheader").all_text_contents()[-4:] == [
        "128 parallel copies",
        "计划轮次",
        "已回收",
        "已解析",
    ]
    assert summary.evaluate("""el => {
        el.scrollLeft = el.scrollWidth;
        const headers = el.querySelectorAll('th');
        const first = headers[0].getBoundingClientRect();
        const last = headers[headers.length - 1].getBoundingClientRect();
        return last.left >= first.right - 1 && last.right <= el.getBoundingClientRect().right + 1;
    }""")
    native_picker = page.evaluate("""CSS.supports("appearance: base-select") &&
        CSS.supports("selector(select::picker(select))")""")
    if native_picker:
        options = copies.locator("option")
    else:
        options = page.get_by_role("listbox", name="并发数", exact=True).get_by_role("option")

    detail = page.get_by_role("region", name="测试项对比表，可横向滚动")
    expect(detail).to_contain_text("400.00 (0.00%)")
    expect(detail).not_to_contain_text("有效轮次")
    copies.click()
    expect(options.last).to_be_visible()
    assert options.all_text_contents() == ["1 parallel copy", "128 parallel copies"]
    assert options.evaluate_all("""options => options.every(option => {
        const bounds = option.getBoundingClientRect();
        const label = new Range();
        label.selectNodeContents(option);
        return option.scrollWidth <= option.clientWidth &&
            [...label.getClientRects()].every(rect =>
                rect.left >= bounds.left && rect.right <= bounds.right &&
                rect.right <= document.documentElement.clientWidth);
    })""")
    options.last.click()
    expect(copies).to_have_value("128")
    expect(detail).to_contain_text("51200.00 (0.00%)")
    expect(detail).not_to_contain_text("有效轮次")
    copies.press("Space")
    expect(options.first).to_be_visible()
    page.keyboard.press("Escape")
    expect(options.first).to_be_hidden()
    expect(copies).to_be_focused()
    expect(copies).to_have_value("128")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


@pytest.mark.parametrize(("width", "text_size"), [(1440, 100), (768, 100), (390, 100), (390, 200)])
def test_report_preview_baseline_download_and_layout(browser_page, ui_server, width, text_size):
    from openpyxl import load_workbook
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    run_id = report_history(server)
    page.set_viewport_size({"width": width, "height": 900})
    if text_size == 200:

        def apply_text_zoom(route):
            response = route.fetch()
            route.fulfill(response=response, body=response.text() + "\nhtml { font-size: 200%; }")

        page.route("**/static/style.css", apply_text_zoom)
    calls = []
    page.on("request", lambda req: calls.append(req.url) if "/report?" in req.url else None)
    ready(page, server)
    page.get_by_role("tab", name="运行记录", exact=True).click()
    open_detail = history_row(page, run_id).get_by_role("button", name="查看详情", exact=True)
    expect(open_detail).to_be_visible()
    assert not calls
    open_detail.click()
    page.locator("#download-report").wait_for()
    assert len(calls) == 1
    expect(page.get_by_role("button", name="生成报告", exact=True)).to_have_count(0)
    panel = page.locator(".report-panel")
    summary = page.get_by_role("region", name="比较组对比表，可横向滚动")
    detail = page.get_by_role("region", name="测试项对比表，可横向滚动")
    assert summary.get_by_role("columnheader").all_text_contents() == [
        "比较组",
        "1 parallel copy",
        "64 parallel copies",
        "计划轮次",
        "已回收",
        "已解析",
    ]
    assert panel.locator(".report-table table").evaluate_all("""tables => tables.every(table => {
        const columns = [...table.tHead.rows[0].cells];
        return [...table.tBodies[0].rows].every(row => [...row.cells].every((cell, index) => {
            const heading = columns[index].getBoundingClientRect();
            const data = cell.getBoundingClientRect();
            return Math.abs(heading.left - data.left) <= 1 &&
                Math.abs(heading.right - data.right) <= 1;
        }));
    })""")
    assert "400.00 (0.00%)" in panel.text_content()
    assert "480.00 (+20.00%)" in panel.text_content()
    expect(summary).not_to_contain_text("有效轮次")

    def check_arrow(table, score, description, color):
        cell = table.get_by_role("cell", name=f"{score} {description}", exact=True).first
        arrow = cell.locator("svg")
        expect(arrow).to_be_visible()
        expect(arrow).to_have_attribute("aria-hidden", "true")
        expect(arrow).to_have_css("color", color)

    check_arrow(summary, "48.00 (+20.00%)", "较基线提升", "rgb(22, 101, 52)")
    check_arrow(detail, "480.00 (+20.00%)", "较基线提升", "rgb(22, 101, 52)")
    for table, neutral_score in ((summary, "40.00 (0.00%)"), (detail, "400.00 (0.00%)")):
        cell = table.get_by_role("cell", name=neutral_score, exact=True).first
        expect(cell).to_be_visible()
        expect(cell.locator("svg")).to_have_count(0)
    page.locator("#report-copies").select_option("64")
    assert "25600.00 (0.00%)" in panel.text_content()
    # Polling must keep the report DOM, selection, and keyboard focus intact.
    page.locator("#report-copies").focus()
    page.wait_for_timeout(2300)
    assert len(calls) == 1
    assert page.locator("#report-copies").input_value() == "64"
    assert page.evaluate("document.activeElement.id") == "report-copies"
    baseline = page.get_by_role("combobox", name="比较基线", exact=True)
    baseline.focus()
    page.evaluate("""() => {
        const selectors = [
            '.report-panel .section-heading', '#report-baseline', '#report-copies',
            '#download-report', '.report-overall .report-table', '.report-panel > .report-table',
        ];
        window.reportLayout = selectors.map(selector => {
            const element = document.querySelector(selector);
            if (element.matches('.report-table')) element.scrollLeft = 36;
            return { element, top: element.getBoundingClientRect().top, left: element.scrollLeft };
        });
        window.reportLayoutStable = () => window.reportLayout.every(({element, top, left}) =>
            element.isConnected && Math.abs(element.getBoundingClientRect().top - top) <= 1
                && element.scrollLeft === left
        );
    }""")
    pending = []
    page.route("**/report?*baseline=*", lambda route: pending.append(route))
    with page.expect_request("**/report?*baseline=*"):
        baseline.select_option("server01/os2/ub")
    expect(panel).to_have_attribute("aria-busy", "true")
    expect(baseline).to_be_focused()
    download_link = page.locator("#download-report")
    expect(download_link).to_be_visible()
    expect(download_link).to_be_disabled()
    assert download_link.get_attribute("href") is None
    assert page.evaluate("window.reportLayoutStable()")
    expect(panel).to_contain_text("25600.00 (0.00%)")
    pending.pop().continue_()
    page.unroute("**/report?*baseline=*")
    expect(panel).to_have_attribute("aria-busy", "false")
    expect(panel).to_contain_text("25600.00 (-16.67%)")
    check_arrow(summary, "40.00 (-16.67%)", "较基线下降", "rgb(180, 35, 24)")
    check_arrow(detail, "25600.00 (-16.67%)", "较基线下降", "rgb(180, 35, 24)")
    expect(baseline).to_be_focused()
    assert page.evaluate("window.reportLayoutStable()")
    with page.expect_download() as download:
        page.locator("#download-report").click()
    result = download.value
    assert result.suggested_filename == f"unixbench-{run_id}.xlsx"
    with result.path().open("rb") as stream:
        book = load_workbook(stream)
    assert book["1 parallel copy"]["B4"].value == "400.00 (-16.67%)"
    assert book["64 parallel copies"]["B4"].value == "25600.00 (-16.67%)"
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert (
        panel.locator(".report-table").first.evaluate(
            "el => getComputedStyle(el.querySelector('td')).position"
        )
        == "sticky"
    )
    with page.expect_request("**/report?*baseline=*"):
        page.get_by_role("button", name="刷新报告", exact=True).click()
    expect(panel).to_have_attribute("aria-busy", "false")
    assert page.locator("#report-baseline").input_value() == "server01/os2/ub"


@pytest.mark.parametrize(("width", "text_size"), [(1440, 100), (320, 100), (390, 200)])
def test_report_aggregation_switch_and_export(browser_page, ui_server, width, text_size):
    from openpyxl import load_workbook
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    run_id = report_history(server)
    page.set_viewport_size({"width": width, "height": 900})
    page.emulate_media(reduced_motion="reduce")
    if text_size == 200:

        def apply_text_zoom(route):
            response = route.fetch()
            route.fulfill(response=response, body=response.text() + "\nhtml { font-size: 200%; }")

        page.route("**/static/style.css", apply_text_zoom)
    open_report_history(page, server, run_id)
    panel = page.get_by_role("region", name="UnixBench 结果报告", exact=True)
    method = panel.get_by_role("combobox", name="统计口径", exact=True)
    metric = panel.get_by_role("combobox", name="数据类型", exact=True)
    baseline = panel.get_by_role("combobox", name="比较基线", exact=True)
    copies = panel.get_by_role("combobox", name="并发数", exact=True)
    summary = panel.get_by_role("region", name="比较组对比表，可横向滚动")
    detail = panel.get_by_role("region", name="测试项对比表，可横向滚动")
    expect(method).to_have_value("mean")
    expect(method).to_have_css("font-size", f"{14 * text_size / 100:g}px")
    expect(metric).to_have_value("index")
    expect(metric).to_have_css("font-size", f"{14 * text_size / 100:g}px")
    if width == 1440:
        method_bounds = method.bounding_box()
        metric_bounds = metric.bounding_box()
        assert metric_bounds["x"] >= method_bounds["x"] + method_bounds["width"]
        assert metric_bounds["y"] == pytest.approx(method_bounds["y"], abs=1)

    page.emulate_media(color_scheme="dark")
    expect(page.locator("html")).to_have_css("color-scheme", "dark")
    for control, names in (
        (method, ["平均数", "中位数"]),
        (metric, ["INDEX", "RESULT"]),
    ):
        options = check_single_line_options(page, control)
        assert options.all_text_contents() == names
        if width == 1440 and (output := os.getenv("AUTOBENCH_UI_SCREENSHOTS")):
            page.screenshot(path=Path(output) / f"{control.get_attribute('id')}-picker.png")
        page.keyboard.press("Escape")
        expect(options.first).to_be_hidden()
    page.emulate_media(color_scheme="light")
    expect(page.locator("html")).to_have_css("color-scheme", "light")

    baseline.select_option("server01/os2/ub")
    copies.select_option("64")
    expect(detail).to_contain_text("25600.00 (-16.67%)")

    method.scroll_into_view_if_needed()
    method.focus()
    page.keyboard.press("Space")
    page.keyboard.press("ArrowDown")
    page.keyboard.press("Enter")
    expect(method).to_have_value("median")
    expect(summary).to_contain_text("20.00 (-58.33%)")
    expect(detail).to_contain_text("12800.00 (-58.33%)")
    expect(panel).to_contain_text("统计口径：中位数")
    expect(method).to_be_focused()
    expect(copies).to_have_value("64")
    expect(baseline).to_have_value("server01/os2/ub")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        panel.screenshot(path=Path(output) / f"unixbench-median-{width}-{text_size}.png")

    with page.expect_download() as received:
        panel.get_by_role("link", name="下载 Excel", exact=True).click()
    with received.value.path().open("rb") as stream:
        book = load_workbook(stream)
    assert book["Summary"]["B14"].value == "20.00 (-58.33%)"
    assert book["64 parallel copies"]["B4"].value == "12800.00 (-58.33%)"
    assert "median" in book["64 parallel copies"]["A2"].value

    with page.expect_response("**/report?*aggregation=median"):
        panel.get_by_role("button", name="刷新报告", exact=True).click()
    expect(panel).to_have_attribute("aria-busy", "false")
    expect(method).to_have_value("median")
    expect(copies).to_have_value("64")
    expect(baseline).to_have_value("server01/os2/ub")

    metric.scroll_into_view_if_needed()
    metric.focus()
    page.keyboard.press("Space")
    page.keyboard.press("ArrowDown")
    page.keyboard.press("Enter")
    expect(metric).to_have_value("result")
    down = detail.get_by_role("cell", name="25600.00 (-58.33%) 较基线下降", exact=True)
    expect(down.locator("svg")).to_have_css("color", "rgb(180, 35, 24)")
    neutral = detail.get_by_role("cell", name="61440.00 (0.00%)", exact=True)
    expect(neutral).to_be_visible()
    expect(neutral.locator("svg")).to_have_count(0)
    expect(metric).to_be_focused()
    expect(copies).to_have_value("64")
    expect(baseline).to_have_value("server01/os2/ub")
    expect(method).to_have_value("median")
    expect(panel).to_contain_text("数据类型：RESULT")
    assert summary.get_by_role("columnheader").all_text_contents() == [
        "比较组",
        "计划轮次",
        "已回收",
        "已解析",
    ]
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        panel.screenshot(path=Path(output) / f"unixbench-result-{width}-{text_size}.png")

    with page.expect_download() as received:
        panel.get_by_role("link", name="下载 Excel", exact=True).click()
    with received.value.path().open("rb") as stream:
        book = load_workbook(stream)
    assert book["64 parallel copies"]["B4"].value == "25600.00 (-58.33%)"

    with page.expect_response("**/report?*aggregation=median&metric=result"):
        panel.get_by_role("button", name="刷新报告", exact=True).click()
    expect(panel).to_have_attribute("aria-busy", "false")
    expect(metric).to_have_value("result")
    baseline.select_option("server01/os1/ub")
    up = detail.get_by_role("cell", name="61440.00 (+140.00%) 较基线提升", exact=True)
    expect(up.locator("svg")).to_have_css("color", "rgb(22, 101, 52)")
    baseline.select_option("server01/os2/ub")
    expect(down.locator("svg")).to_be_visible()
    metric.select_option("index")
    expect(detail).to_contain_text("12800.00 (-58.33%)")
    expect(summary).to_contain_text("20.00 (-58.33%)")
    method.select_option("mean")
    expect(summary).to_contain_text("40.00 (-16.67%)")
    expect(detail).to_contain_text("25600.00 (-16.67%)")
    expect(panel).to_contain_text("统计口径：平均数")


def test_report_aggregation_ignores_stale_response_and_retries_failure(browser_page, ui_server):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    run_id = report_history(server)
    open_report_history(page, server, run_id)
    panel = page.get_by_role("region", name="UnixBench 结果报告", exact=True)
    method = panel.get_by_role("combobox", name="统计口径", exact=True)
    download = panel.get_by_role("link", name="下载 Excel", exact=True)
    expect(download).to_be_visible()
    pending = []
    median_route = f"**/api/runs/{run_id}/report?*aggregation=median"
    page.route(median_route, lambda route: pending.append(route))
    with page.expect_request(median_route):
        method.select_option("median")
    expect(panel).to_have_attribute("aria-busy", "true")
    expect(download).to_be_disabled()
    expect(panel).to_contain_text("统计口径：平均数")
    expect(panel).to_contain_text("400.00 (0.00%)")
    with page.expect_response("**/report?*aggregation=mean"):
        method.select_option("mean")
    expect(panel).to_have_attribute("aria-busy", "false")
    with page.expect_response(median_route) as received:
        pending.pop().continue_()
    assert received.value.json()["aggregation"] == "median"
    expect(panel).to_contain_text("统计口径：平均数")
    expect(download).to_have_attribute("href", re.compile(r"aggregation=mean$"))

    with page.expect_request(median_route):
        method.select_option("median")
    expect(download).to_be_disabled()
    pending.pop().fulfill(status=500, json={"detail": "模拟读取失败"})
    expect(panel.get_by_role("alert")).to_have_text("报告生成失败：模拟读取失败")
    expect(download).to_be_hidden()
    expect(panel).to_contain_text("统计口径：平均数")
    expect(method).to_have_value("median")
    page.unroute(median_route)
    with page.expect_response(median_route):
        panel.get_by_role("button", name="重试", exact=True).click()
    expect(panel).to_contain_text("统计口径：中位数")
    expect(panel).to_contain_text("200.00 (0.00%)")
    expect(download).to_have_attribute("href", re.compile(r"aggregation=median$"))


def test_report_loading_error_retry_and_empty_state(browser_page, ui_server):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    run_id = report_history(server, empty=True)
    pending = []
    report_route = f"**/api/runs/{run_id}/report?*"
    page.route(report_route, lambda route: pending.append(route))
    with page.expect_request(report_route):
        open_report_history(page, server, run_id)
    panel = page.get_by_role("region", name="UnixBench 结果报告", exact=True)
    expect(panel).to_have_attribute("aria-busy", "true")
    expect(panel.get_by_role("button", name="刷新报告", exact=True)).to_be_hidden()
    expect(panel.get_by_role("status")).to_have_text("正在读取已回收的正式轮次…")
    assert len(pending) == 1
    pending.pop().fulfill(status=500, json={"detail": "模拟读取失败"})
    expect(panel.get_by_role("alert")).to_have_text("报告生成失败：模拟读取失败")
    page.unroute(report_route)
    panel.get_by_role("button", name="重试", exact=True).click()
    page.get_by_text("暂无可解析的 INDEX 结果。结果回收后可刷新报告。", exact=True).wait_for()
    expect(panel.get_by_role("button", name="刷新报告", exact=True)).to_be_enabled()
    summary = page.get_by_role("region", name="比较组对比表，可横向滚动")
    assert summary.get_by_role("columnheader").all_text_contents() == [
        "比较组",
        "计划轮次",
        "已回收",
        "已解析",
    ]
    assert summary.get_by_role("row").nth(1).get_by_role("cell").all_text_contents()[1:] == [
        "3",
        "0",
        "0",
    ]
    assert page.locator(".report-warnings").get_attribute("open") is not None


def test_report_stale_baseline_response_cannot_replace_new_selection(browser_page, ui_server):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    run_id = report_history(server)
    open_report_history(page, server, run_id)
    page.locator("#download-report").wait_for()
    pending = []
    page.route("**/report?*baseline=*", lambda route: pending.append(route))
    page.locator("#report-baseline").select_option("server01/os2/ub")
    page.locator("#report-baseline").select_option("server01/os1/ub")
    page.wait_for_timeout(50)
    assert len(pending) == 2
    pending[1].continue_()
    expect(page.locator(".report-panel")).to_have_attribute("aria-busy", "false")
    pending[0].continue_()
    page.wait_for_timeout(150)
    assert page.locator("#report-baseline").input_value() == "server01/os1/ub"
    assert "480.00 (+20.00%)" in page.locator(".report-panel").text_content()


def test_report_stale_response_does_not_leak_into_another_run(browser_page, ui_server):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    first = report_history(server)
    second = report_history(server, empty=True)
    pending = []
    first_report = f"**/api/runs/{first}/report?*"
    page.route(first_report, lambda route: pending.append(route))
    with page.expect_request(first_report):
        open_report_history(page, server, first)
    page.locator("#back-to-runs").click()
    history_row(page, second).get_by_role("button", name="查看详情", exact=True).click()
    panel = page.get_by_role("region", name="UnixBench 结果报告", exact=True)
    download = panel.get_by_role("link", name="下载 Excel", exact=True)
    expect(download).to_be_visible()
    assert download.get_attribute("href").split("?", 1)[0] == f"/api/runs/{second}/report.xlsx"
    with page.expect_response(first_report) as received:
        pending.pop().continue_()
    assert received.value.json()["run_id"] == first
    expect(panel).to_contain_text("暂无可解析的 INDEX 结果。")
    expect(panel).not_to_contain_text("400.00")


@pytest.mark.parametrize("mode", ["reflow", "text-zoom", "text-spacing"])
def test_accessible_workbench_layout(browser_page, ui_server, mode):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    page.set_viewport_size({"width": 320 if mode == "reflow" else 1440, "height": 900})
    page.emulate_media(reduced_motion="reduce")
    override = ""
    if mode == "text-zoom":
        override = "html { font-size: 200% !important; }"
    if mode == "text-spacing":
        override = """
          * { line-height: 1.5 !important; letter-spacing: .12em !important;
              word-spacing: .16em !important; }
          p { margin-bottom: 2em !important; }
        """
    if override:
        def apply_user_styles(route):
            response = route.fetch()
            route.fulfill(response=response, body=response.text() + "\n" + override)

        page.route("**/static/style.css", apply_user_styles)
    ready(page, server, startup_path=server.existing)
    scale = 2 if mode == "text-zoom" else 1
    host = page.locator("#input-machines-0-ssh-host")
    expect(host).to_have_css("font-size", f"{14 * scale}px")
    auth = page.get_by_role("combobox", name="认证方式", exact=True)
    expect(auth).to_have_css("font-size", f"{14 * scale}px")
    for step in ["连接机器", "选择系统", "设置测试", "运行设置", "检查运行"]:
        open_step(page, step)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), step
    expect(page.locator(".review-panel h2")).to_have_css("font-size", f"{20 * scale}px")
    expect(page.locator(".review-panel .stat strong").first).to_have_css(
        "font-size", f"{32 * scale}px"
    )
    page.get_by_role("tab", name="运行记录").click()
    page.get_by_role("button", name="更改位置…").click()
    confirm = page.get_by_role("button", name="选择目录", exact=True)
    expect(confirm).to_be_enabled()
    box = page.locator("#file-dialog").bounding_box()
    assert box["x"] >= 0 and box["x"] + box["width"] <= page.viewport_size["width"]
    page.keyboard.press("Escape")
    expect(page.get_by_role("button", name="更改位置…")).to_be_focused()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def test_file_picker_keeps_keyboard_selection_and_restores_focus(browser_page, ui_server):
    from playwright.sync_api import expect

    page = browser_page
    ready(page, ui_server, startup_path=ui_server.existing)
    page.locator("#file-menu summary").click()
    page.get_by_role("button", name="打开服务器配置…").press("Enter")
    entry = page.get_by_role("button", name="existing.yaml 文件", exact=True)
    entry.press("Space")
    expect(entry).to_be_focused()
    expect(entry).to_have_attribute("aria-pressed", "true")
    expect(page.get_by_role("button", name="选择文件", exact=True)).to_be_enabled()
    page.keyboard.press("Escape")
    expect(page.get_by_role("button", name="文件操作")).to_be_focused()


def test_runs_retry_retains_last_known_list(browser_page, ui_server):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    run_id = report_history(server)
    ready(page, server, startup_path=server.existing)
    page.get_by_role("tab", name="运行记录").click()
    row = history_row(page, run_id)
    expect(row).to_be_visible()
    page.route("**/api/runs?*", lambda route: route.fulfill(
        status=503, json={"detail": "服务暂时不可用"}
    ))
    expect(page.get_by_role("status").filter(has_text="数据可能已过期")).to_be_visible()
    expect(row).to_be_visible()
    page.unroute("**/api/runs?*")
    expect(page.get_by_role("status").filter(has_text="数据可能已过期")).to_be_hidden()


@pytest.mark.skipif(
    not os.getenv("AUTOBENCH_UI_SCREENSHOTS"),
    reason="set AUTOBENCH_UI_SCREENSHOTS to capture Chromium reference screenshots",
)
def test_capture_workbench_reference_screens(browser_page, ui_server):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    output = Path(os.environ["AUTOBENCH_UI_SCREENSHOTS"])
    output.mkdir(parents=True, exist_ok=True)
    page.emulate_media(reduced_motion="reduce")
    page.set_viewport_size({"width": 1440, "height": 900})
    run_id = report_history(server)
    ready(page, server, startup_path=server.existing)

    def capture(name):
        page.screenshot(path=output / f"{name}.png", animations="disabled", full_page=True)

    capture("01-connection")
    page.get_by_role("combobox", name="认证方式", exact=True).press("Space")
    page.get_by_role("option", name="密钥认证", exact=True).wait_for()
    capture("02-select-focus")
    page.keyboard.press("Escape")
    open_step(page, "选择系统")
    capture("03-systems")
    page.get_by_role("button", name="编辑系统配置 os1", exact=True).click()
    capture("04-system")
    open_step(page, "设置测试")
    capture("05-benchmarks")
    open_step(page, "运行设置")
    capture("06-settings")
    open_step(page, "检查运行")
    capture("07-review")
    page.get_by_role("tab", name="运行记录").click()
    history_row(page, run_id).wait_for()
    capture("08-history")
    page.get_by_role("button", name="查看详情", exact=True).first.click()
    expect(page.get_by_role("heading", name="运行详情", exact=True)).to_be_visible()
    expect(page.get_by_role("link", name="下载 Excel", exact=True)).to_be_visible()
    capture("09-run")
    page.locator("#back-to-runs").click()
    page.get_by_role("button", name="更改位置…").click()
    expect(page.get_by_role("button", name="选择目录", exact=True)).to_be_enabled()
    capture("10-picker")
    page.route("**/api/files?*", lambda route: route.fulfill(
        status=403, json={"detail": "无权读取此目录"}
    ))
    page.get_by_role("button", name="前往", exact=True).click()
    page.get_by_role("alert").filter(has_text="无权读取此目录").wait_for()
    capture("11-picker-error")
    page.keyboard.press("Escape")
    page.set_viewport_size({"width": 390, "height": 844})
    page.get_by_role("tab", name="测试配置").click()
    open_step(page, "连接机器")
    capture("12-connection-mobile")


def test_forced_colors_keeps_keyboard_focus_visible(browser_page, ui_server):
    from playwright.sync_api import expect

    page = browser_page
    page.emulate_media(forced_colors="active", reduced_motion="reduce")
    ready(page, ui_server, startup_path=ui_server.existing)
    host = page.locator("#input-machines-0-ssh-host")
    host.focus()
    expect(host).to_have_css("outline-style", "solid")
    expect(host).to_have_css("outline-width", "2px")
    page.keyboard.press("Tab")
    port = page.get_by_role("spinbutton", name="端口")
    expect(port).to_be_focused()
    expect(port).to_have_css("outline-style", "solid")
    for selector in ["body", ".topbar", ".brand-mark", ".plan-heading", "#primary-action"]:
        expect(page.locator(selector)).to_have_css("background-image", "none")
    auth = page.get_by_role("combobox", name="认证方式", exact=True)
    auth.press("Space")
    expect(auth.locator("option:checked")).to_have_css("outline-style", "solid")
    page.keyboard.press("Escape")
    expect(auth).to_be_focused()


@pytest.mark.parametrize("reduced_motion", ["no-preference", "reduce"])
def test_motion_keeps_step_disclosure_and_switch_state_immediate(
    browser_page, ui_server, reduced_motion
):
    from playwright.sync_api import expect

    page = browser_page
    page.emulate_media(reduced_motion=reduced_motion)
    ready(page, ui_server, startup_path=ui_server.existing)
    duration = "0s" if reduced_motion == "reduce" else "0.16s"

    settings = page.get_by_role("button", name="运行设置")
    settings.evaluate("el => window.originalStep = el")
    open_step(page, "设置测试")
    warmup = page.get_by_role("checkbox", name="预热", exact=True)
    initial_checked = warmup.is_checked()
    warmup.press("Space")
    assert warmup.is_checked() != initial_checked
    warmup.press("Space")
    assert warmup.is_checked() == initial_checked
    assert warmup.evaluate("el => getComputedStyle(el, '::before').transitionDuration") == duration

    settings.press("Space")
    assert settings.evaluate("el => el === window.originalStep")
    expect(settings).to_have_attribute("aria-current", "step")
    step_number = settings.locator(".step-number")
    assert step_number.evaluate("el => getComputedStyle(el).transitionDuration.split(', ')[0]") == (
        duration
    )
    policy = page.get_by_text("高级调度设置", exact=True)
    accordion = page.locator("details").filter(has=policy)
    summary = accordion.locator("summary")
    policy_open = accordion.evaluate("el => el.open")
    if not policy_open:
        summary.press("Space")
    interval = page.get_by_label("轮询间隔（秒）", exact=True)
    interval.fill("4")
    summary.press("Space")
    assert not accordion.evaluate("el => el.open")
    assert interval.evaluate("el => { el.focus(); return document.activeElement !== el; }")
    summary.press("Space")
    assert accordion.evaluate("el => el.open")
    expect(interval).to_have_value("4")
    expect(accordion.locator(".disclosure-chevron")).to_have_css("rotate", "90deg")
    if page.evaluate("CSS.supports('interpolate-size: allow-keywords')"):
        accordion_duration = accordion.evaluate(
            "el => getComputedStyle(el, '::details-content').transitionDuration.split(', ')[0]"
        )
        assert accordion_duration == ("0s" if reduced_motion == "reduce" else "0.2s")
    assert not page.locator("#config-step-content").evaluate("el => el.getAnimations().length")


@pytest.mark.parametrize(
    "width,motion,zoom",
    [(1440, "no-preference", 100), (320, "no-preference", 100), (390, "reduce", 200)],
)
def test_wizard_and_system_motion_keep_persistent_layout(
    browser_page, ui_server, width, motion, zoom
):
    from playwright.sync_api import expect

    page = browser_page
    page.set_viewport_size({"width": width, "height": 900})
    page.emulate_media(reduced_motion=motion)
    track_navigation_motion(page)
    ready(page, ui_server, startup_path=ui_server.existing)
    page.evaluate("(zoom) => document.documentElement.style.fontSize = zoom + '%'", zoom)
    host = page.get_by_role("textbox", name="主机地址 *", exact=True)
    saved_host = host.input_value()
    host.fill("")
    click_primary(page)
    expect(page.get_by_text("请填写主机地址。", exact=False).first).to_be_visible()
    expect(page.locator("#wizard-step-0")).to_have_attribute("aria-current", "step")
    expect(page.locator("[data-navigation-motion]")).to_have_count(0)
    host.fill(saved_host)

    page.evaluate("""() => {
        window.persistentLayout = ['.topbar', '#wizard-options', '.plan-heading']
            .map(selector => [selector, document.querySelector(selector)]);
    }""")

    def check_motion(target, count):
        if motion == "no-preference":
            page.wait_for_function("(count) => window.navigationMotion.length === count", arg=count)
        expect(page.locator("[data-navigation-motion]")).to_have_count(0)
        assert page.locator(target).evaluate("el => getComputedStyle(el).translate") == "none"
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    click_primary(page)
    expect(page.get_by_role("heading", name="参与测试的系统")).to_be_focused()
    check_motion("#config-step-content", 1)
    system = page.get_by_role("button", name="os1", exact=True)
    system.press("Enter")
    back = page.get_by_role("button", name="返回系统列表", exact=True)
    expect(back).to_be_focused()
    check_motion(".system-content", 2)
    back.press("Enter")
    expect(system).to_be_focused()
    check_motion(".system-content", 3)
    open_step(page, "连接机器")
    expect(host).to_have_value(saved_host)
    check_motion("#config-step-content", 4)
    assert page.evaluate("""window.persistentLayout.every(([selector, element]) =>
        document.querySelector(selector) === element && !element.getAnimations().length)""")
    assert page.evaluate("window.navigationMotion") == (
        [
            ["config-step-content", "forward", 200, [8, 0]],
            ["system-content", "page", 180, [0, 4]],
            ["system-content", "page", 180, [0, 4]],
            ["config-step-content", "backward", 200, [-8, 0]],
        ]
        if motion == "no-preference"
        else []
    )


def test_rapid_navigation_interrupts_previous_motion(browser_page, ui_server):
    from playwright.sync_api import expect

    page = browser_page
    track_navigation_motion(page)
    ready(page, ui_server, startup_path=ui_server.existing)
    result = page.evaluate("""async () => {
        const body = document.getElementById('config-step-content');
        const click = (id) => document.getElementById(id).click();
        click('wizard-step-1');
        const first = body.getAnimations()[0];
        click('wizard-step-2');
        const second = body.getAnimations()[0];
        await Promise.resolve();
        click('wizard-step-2');
        const same = body.getAnimations()[0] === second;
        click('tab-runs');
        const runs = document.getElementById('runs-overview');
        const third = runs.getAnimations()[0];
        click('tab-config');
        return {
            distinct: first !== second,
            same,
            cancelled: [first, second, third].every(animation => animation.playState === 'idle'),
            active: [...document.querySelectorAll('[data-navigation-motion]')].map(el => el.id),
        };
    }""")
    assert result == {
        "distinct": True,
        "same": True,
        "cancelled": True,
        "active": ["config-step-content"],
    }
    expect(page.get_by_role("tab", name="测试配置")).to_have_attribute("aria-selected", "true")
    expect(page.locator("#wizard-step-2")).to_have_attribute("aria-current", "step")
    expect(page.get_by_role("heading", name="UnixBench 测试")).to_be_visible()
    expect(page.locator("[data-navigation-motion]")).to_have_count(0)
    assert page.evaluate("window.navigationMotion") == [
        ["config-step-content", "page", 180, [0, 4]]
    ]


def test_cancelled_navigation_and_browser_history_do_not_replay_motion(browser_page, ui_server):
    from playwright.sync_api import expect

    page, server = browser_page, ui_server
    track_navigation_motion(page)
    ready(page, server, startup_path=server.existing)
    host = page.get_by_role("textbox", name="主机地址 *", exact=True)
    host.fill("unsaved.example")
    page.evaluate("() => { window.confirm = () => false; }")
    reveal_file_menu(page)
    page.locator("#new-config").click()
    expect(host).to_have_value("unsaved.example")
    expect(page.get_by_role("tab", name="测试配置")).to_have_attribute("aria-selected", "true")
    assert page.evaluate("window.navigationMotion") == []

    page.route(
        "**/navigation-check",
        lambda route: route.fulfill(
            content_type="text/html",
            body="<h1>Navigation check</h1>",
        ),
    )
    with page.expect_navigation(url="**/navigation-check"):
        page.evaluate("""() => {
            document.getElementById('tab-runs').click();
            location.assign('/navigation-check');
        }""")
    page.go_back()
    page.wait_for_function("""() => document.querySelector(
        '#startup-dialog[open], #page-runs:not([hidden])'
    )""")
    if page.locator("#startup-dialog").is_visible():
        complete_startup(page, server.existing)
    expect(page.locator("[data-navigation-motion]")).to_have_count(0)
    page.go_forward()
    expect(page.get_by_role("heading", name="Navigation check")).to_be_visible()


@pytest.mark.parametrize(
    "width,motion", [(1440, "no-preference"), (390, "no-preference"), (390, "reduce")]
)
def test_file_picker_fades_with_backdrop_and_keeps_layout(browser_page, ui_server, width, motion):
    from playwright.sync_api import expect

    page = browser_page
    page.set_viewport_size({"width": width, "height": 720})
    page.emulate_media(reduced_motion=motion)
    ready(page, ui_server, startup_path=ui_server.existing)
    page.get_by_role("tab", name="运行记录").click()
    opener = page.get_by_role("button", name="更改位置…", exact=True)
    opener.focus()

    def sample_fade(trigger):
        return trigger.evaluate(
            """button => {
                const dialog = document.getElementById('file-dialog');
                button.click();
                const fades = document.getAnimations().filter(animation =>
                    animation.effect.target === dialog &&
                    animation.transitionProperty === 'opacity'
                );
                for (const fade of fades) fade.currentTime = fade.effect.getTiming().duration / 2;
                const backdrop = getComputedStyle(dialog, '::backdrop');
                const slide = dialog.getAnimations().find(animation =>
                    animation.transitionProperty === 'translate'
                );
                return {
                    opacities: [Number(getComputedStyle(dialog).opacity), Number(backdrop.opacity)],
                    offset: slide?.effect.getKeyframes()[0].translate ?? null,
                    duration: slide?.effect.getTiming().duration ?? null,
                    hitTest: backdrop.pointerEvents,
                    bounds: dialog.getBoundingClientRect().toJSON(),
                };
            }"""
        )

    opened = sample_fade(opener)
    expect(page.get_by_role("button", name="选择目录", exact=True)).to_be_enabled()
    dialog = page.locator("#file-dialog")
    expect(dialog).to_have_css("opacity", "1")
    bounds = dialog.bounding_box()
    closed = sample_fade(dialog.get_by_role("button", name="取消", exact=True))

    if motion == "reduce":
        assert opened["opacities"] == [1, 1]
        assert opened["offset"] is None
        assert closed["opacities"] == [0, 0]
        assert dialog.is_hidden()
    else:
        assert opened["offset"] == "0px 8px"
        assert opened["duration"] == 200
        for sample in (opened, closed):
            panel, backdrop = sample["opacities"]
            assert 0 < panel < 1
            assert backdrop == pytest.approx(panel, abs=0.02)
        for key, value in bounds.items():
            assert closed["bounds"][key] == pytest.approx(value, abs=1)
        dialog.wait_for(state="hidden")
    assert closed["hitTest"] == "none"
    expect(opener).to_be_focused()


def test_modal_exit_restores_focus_and_allows_immediate_reopen(browser_page, ui_server):
    from playwright.sync_api import expect

    page = browser_page
    ready(page, ui_server, startup_path=ui_server.existing)
    page.get_by_role("tab", name="运行记录").click()
    opener = page.get_by_role("button", name="更改位置…", exact=True)
    opener.click()
    dialog = page.locator("#file-dialog")
    expect(page.get_by_role("button", name="选择目录", exact=True)).to_be_enabled()
    page.keyboard.press("Escape")
    assert not dialog.evaluate("el => el.open")
    expect(opener).to_be_focused()
    assert dialog.evaluate(
        "el => { el.querySelector('input').focus(); return !el.contains(document.activeElement); }"
    )
    point = opener.bounding_box()
    page.mouse.click(point["x"] + point["width"] / 2, point["y"] + point["height"] / 2)
    expect(page.get_by_role("button", name="选择目录", exact=True)).to_be_enabled()
    page.keyboard.press("Escape")
    dialog.wait_for(state="hidden")
    expect(opener).to_be_focused()


@pytest.mark.parametrize("width,zoom", [(1440, 1), (390, 1), (390, 2)])
def test_run_history_delete_and_merge(browser_page, ui_server, width, zoom):
    from playwright.sync_api import expect
    from test_history import completed_run

    from autobench.storage import Store

    page = browser_page
    page.set_viewport_size({"width": width, "height": 850})
    store = Store(ui_server.config.policy.state_dir)
    first, first_root = completed_run(store, ui_server.config)
    second, second_root = completed_run(store, ui_server.config)
    if zoom == 2:

        def apply_user_styles(route):
            response = route.fetch()
            route.fulfill(
                response=response,
                body=response.text() + "\nhtml { font-size: 200% !important; }",
            )

        page.route("**/static/style.css", apply_user_styles)
    ready(page, ui_server, startup_path=ui_server.existing)
    page.get_by_role("tab", name="运行记录", exact=True).click()
    search = page.get_by_role("textbox", name="搜索运行")
    search.fill(first)
    row = history_row(page, first)
    select = row.get_by_role("checkbox", name="选择运行", exact=True)
    select.focus()
    page.keyboard.press("Space")
    expect(select).to_be_checked()
    store.set_run_status(first, "failed")
    expect(row.get_by_text("失败", exact=True)).to_be_visible()
    expect(select).to_be_focused()
    expect(select).to_be_checked()
    search.fill(second)
    history_row(page, second).get_by_role("checkbox", name="选择运行", exact=True).check()
    merge = page.get_by_role("button", name="合并记录…")
    expect(page.get_by_role("status").filter(has_text="已选择 2 条记录")).to_be_visible()
    merge.click()
    dialog = page.get_by_role("dialog", name="合并运行记录")
    expect(dialog.get_by_role("button", name="取消")).to_be_focused()
    expect(dialog.get_by_role("listitem")).to_have_text([first, second])
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    box = dialog.bounding_box()
    assert box["x"] >= 0 and box["x"] + box["width"] <= width
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        page.screenshot(path=Path(output) / f"run-merge-{width}-{zoom}.png", animations="disabled")
    page.keyboard.press("Escape")
    expect(merge).to_be_focused()
    merge.click()

    def conflict(route):
        route.fulfill(status=409, json={"detail": "运行正在使用"})

    page.route("**/api/runs/merge", conflict)
    confirm = dialog.get_by_role("button", name="创建合并记录")
    confirm.click()
    expect(dialog.get_by_role("alert")).to_have_text("运行正在使用")
    page.unroute("**/api/runs/merge", conflict)
    confirm.click()
    expect(page.get_by_role("heading", name="运行详情", exact=True)).to_be_visible()
    detail = page.locator("#run-detail")
    expect(detail.get_by_text("已合并", exact=True)).to_be_visible()
    expect(detail.locator(".run-summary > .callout")).to_have_count(0)
    expect(detail.locator(".run-monitor-panel:not([open])")).to_have_count(2)
    sources = page.get_by_text("来源记录", exact=True)
    sources.click()
    expect(page.locator(".run-source-list").get_by_text(first, exact=True)).to_be_visible()
    expect(page.locator(".run-source-list").get_by_text(second, exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="仅收集结果")).to_have_count(0)
    assert first_root.is_dir() and second_root.is_dir()
    page.get_by_role("button", name="返回运行列表").click()
    expect(search).to_have_value(second)
    search.fill("")
    remove = page.get_by_role("button", name=f"删除运行 {second}", exact=True)
    remove.click()
    delete_dialog = page.get_by_role("dialog", name="删除运行记录")
    expect(delete_dialog.get_by_role("listitem")).to_have_text(second)
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        page.screenshot(path=Path(output) / f"run-delete-{width}-{zoom}.png", animations="disabled")
    page.keyboard.press("Escape")
    expect(remove).to_be_focused()
    assert second_root.is_dir()
    remove.click()
    delete_dialog.get_by_role("button", name="删除记录", exact=True).click()
    expect(remove).to_have_count(0)
    expect(row.get_by_role("button", name="查看详情")).to_be_focused()
    assert not second_root.exists() and first_root.is_dir()
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    store.close()


def test_run_detail_summary_and_monitor_reflow(browser_page, ui_server):
    from playwright.sync_api import expect

    from autobench.storage import Store

    page, server = browser_page, ui_server
    config = server.config
    config.benchmarks[0].id = "unixbench01"
    config.machines[0].systems[0].id = "openeuler"
    config.machines[0].systems[1].id = "kylin"
    config.benchmarks[0].repetitions = 1
    store = Store(config.policy.state_dir)
    try:
        run_id = store.create(config)
        store.rename_run(run_id, "test2")
        for job in store.jobs(run_id):
            store.update(job["id"], "succeeded")
            for message in (
                "submitting detached benchmark job",
                "building",
                "stabilizing (52s remaining)",
                "预热中",
                "switching system",
                "running",
                "collecting artifacts (succeeded)",
                "archived: succeeded",
            ):
                store.event(run_id, job["id"], message)
        store.set_run_status(run_id, "succeeded")
    finally:
        store.close()
    (config.policy.output_dir / run_id / "summary.txt").write_text("fixture result")

    page.emulate_media(reduced_motion="reduce")
    ready(page, server, startup_path=server.existing)
    page.get_by_role("tab", name="运行记录").click()
    page.get_by_role("button", name="查看详情", exact=True).click()
    detail = page.locator("#run-detail")
    title = detail.get_by_role("heading", name="test2 运行详情")
    log = detail.get_by_label("运行事件日志")
    archive = detail.get_by_role("link", name="下载完整归档", exact=True)
    panels = detail.locator(".run-monitor-panel")
    expect(detail.locator(".run-monitor-panel:not([open])")).to_have_count(2)
    for summary in panels.locator("summary").all():
        summary.press("Enter")
    expect(log).to_contain_text("archived: succeeded")
    expect(archive).to_be_visible()
    expect(detail.get_by_role("progressbar", name="已结束任务")).to_have_attribute("value", "2")
    expect(detail.get_by_text("(100%)", exact=True)).to_be_visible()

    output = os.getenv("AUTOBENCH_UI_SCREENSHOTS")
    if output:
        Path(output).mkdir(parents=True, exist_ok=True)
    for width in (1920, 1440, 1280, 1024, 768, 390, 320):
        page.set_viewport_size({"width": width, "height": 900})
        task_box, events_box = (panel.bounding_box() for panel in panels.all())
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), width
        if width >= 1280:
            assert task_box["y"] == pytest.approx(events_box["y"], abs=1)
            assert task_box["height"] == pytest.approx(events_box["height"], abs=1)
            assert task_box["x"] + task_box["width"] < events_box["x"]
            assert title.bounding_box()["x"] < archive.bounding_box()["x"]
            assert archive.bounding_box()["y"] < task_box["y"]
        else:
            assert task_box["x"] == pytest.approx(events_box["x"], abs=1)
            assert task_box["y"] + task_box["height"] < events_box["y"]
        if output and width in (1440, 390):
            page.evaluate("scrollTo(0, 0)")
            page.screenshot(path=Path(output) / f"run-detail-{width}.png", full_page=True)

    page.set_viewport_size({"width": 1440, "height": 900})
    page.evaluate("document.documentElement.style.fontSize = '200%'")
    expect(title).to_have_css("font-size", "40px")
    expect(log).to_have_css("font-size", "26px")
    assert panels.nth(0).bounding_box()["x"] == pytest.approx(panels.nth(1).bounding_box()["x"])
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.emulate_media(forced_colors="active")
    archive.press("Tab")
    expect(panels.nth(0).locator("summary")).to_be_focused()
    expect(panels.nth(0).locator("summary")).to_have_css("outline-style", "solid")
    page.set_viewport_size({"width": 320, "height": 900})
    page.evaluate(
        """() => {
            document.documentElement.style.fontSize = '';
            const sheet = [...document.styleSheets].find(sheet => sheet.href?.endsWith('/style.css'));
            sheet.insertRule('* { line-height: 1.5 !important; letter-spacing: .12em !important;'
                + ' word-spacing: .16em !important; }', sheet.cssRules.length);
            sheet.insertRule('p { margin-bottom: 2em !important; }', sheet.cssRules.length);
        }"""
    )
    assert detail.evaluate("el => el.scrollWidth <= el.clientWidth")


@pytest.mark.parametrize("status", ["failed", "cancelled"])
def test_run_detail_opens_task_and_event_panels_for_unsuccessful_runs(
    browser_page, ui_server, status
):
    from playwright.sync_api import expect

    from autobench.storage import Store

    page, server = browser_page, ui_server
    store = Store(server.config.policy.state_dir)
    try:
        run_id = store.create(server.config)
        for job in store.jobs(run_id):
            store.update(job["id"], status)
        store.set_run_status(run_id, status)
    finally:
        store.close()

    ready(page, server, startup_path=server.existing)
    page.get_by_role("tab", name="运行记录").click()
    page.get_by_role("button", name="查看详情", exact=True).click()
    expect(page.get_by_role("region", name="机器与系统任务表")).to_be_visible()
    expect(page.get_by_label("运行事件日志")).to_be_visible()


@pytest.mark.parametrize(
    "width,motion", [(1440, "no-preference"), (390, "no-preference"), (390, "reduce")]
)
def test_run_detail_disclosures_animate_open_and_closed(browser_page, ui_server, width, motion):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 850})
    page.emulate_media(reduced_motion=motion)
    runs = [report_history(server), report_history(server)]
    merged = page.request.post(
        f"{server.url}/api/runs/merge",
        data={"state_dir": str(server.config.policy.state_dir), "run_ids": runs},
    )
    assert merged.ok, merged.text()
    ready(page, server, startup_path=server.existing)
    page.get_by_role("tab", name="运行记录").click()
    history_row(page, merged.json()["run_id"]).get_by_role("button", name="查看详情").click()
    root = page.locator("#run-detail")
    root.locator(".report-warnings").wait_for()
    root.locator(".artifact-folder").first.wait_for()

    for name in [
        "[data-sources]",
        "[data-matrix]",
        "[data-events]",
        ".report-warnings",
        ".artifact-folder",
        ".file-location",
    ]:
        states = root.locator(name).first.evaluate(
            """async disclosure => {
                // Reveal any ancestor folders before sampling a nested file location.
                for (let parent = disclosure.parentElement.closest('details');
                     parent; parent = parent.parentElement.closest('details')) parent.open = true;
                const summary = disclosure.querySelector(':scope > summary');
                const style = () => getComputedStyle(disclosure, '::details-content');
                const size = () => parseFloat(style().blockSize);
                const nextPanel = disclosure.closest('.run-summary')?.nextElementSibling;
                const nextFrame = () => new Promise(requestAnimationFrame);
                await nextFrame();
                const states = [];
                for (let action = 0; action < 2; action++) {
                    const offsets = [];
                    const sample = () => {
                        const height = size();
                        if (nextPanel)
                            offsets.push(nextPanel.getBoundingClientRect().top + scrollY - height);
                        return height;
                    };
                    const before = sample();
                    summary.click();
                    const immediate = sample();
                    const start = performance.now();
                    const frames = [];
                    while (performance.now() - start < 250) {
                        await nextFrame();
                        frames.push(sample());
                    }
                    const after = sample();
                    const low = Math.min(before, after), high = Math.max(before, after);
                    states.push({
                        open: disclosure.open,
                        before, immediate, after,
                        intermediate: frames.some(frame => frame > low && frame < high),
                        extraShift: offsets.length ? Math.max(...offsets) - Math.min(...offsets) : 0,
                    });
                }
                return states;
            }"""
        )
        assert {state["open"] for state in states} == {True, False}, name
        for state in states:
            assert state["extraShift"] == pytest.approx(0, abs=1), name
            if state["open"]:
                assert state["after"] > state["before"], name
            else:
                assert state["after"] == 0, name
            if motion == "reduce":
                assert state["immediate"] == state["after"], name
                assert not state["intermediate"], name
            else:
                assert state["intermediate"], name


@pytest.mark.parametrize("width", [1440, 390])
def test_run_events_keep_focused_log_and_scroll_position(browser_page, ui_server, width):
    from playwright.sync_api import expect

    from autobench.storage import Store

    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 900})
    server.config.benchmarks[0].repetitions = 12
    store = Store(server.config.policy.state_dir)
    run_id = store.create(server.config)
    job_id = store.jobs(run_id)[0]["id"]
    store.close()
    events = [
        {"sequence": i, "time": 1700000000, "message": f"采集测试事件 {i:03d}"}
        for i in range(1, 81)
    ]

    def event_response(route):
        after = int(route.request.url.split("after=")[-1])
        route.fulfill(json=[event for event in events if event["sequence"] > after])

    page.route(f"**/api/runs/{run_id}/events?*", event_response)
    ready(page, server, startup_path=server.existing)
    page.get_by_role("tab", name="运行记录").click()
    page.get_by_role("button", name="查看详情", exact=True).click()
    log = page.get_by_label("运行事件日志")
    expect(log).to_contain_text("采集测试事件 080")
    follow = page.get_by_role("button", name="回到底部", exact=True)
    event_heading = page.locator("summary").filter(has_text="原始运行事件")
    event_heading.press("Enter")
    expect(log).to_be_hidden()
    expect(follow).to_be_hidden()
    event_heading.press("Space")
    expect(log).to_be_visible()
    expect(follow).to_be_visible()
    button_box = follow.bounding_box()
    log_box = log.bounding_box()
    assert button_box["y"] + button_box["height"] <= log_box["y"]
    log.evaluate("el => { el.scrollTop = 0; el.focus({preventScroll: true}); }")
    assert follow.bounding_box() == button_box
    assert log.bounding_box() == log_box
    tasks = page.get_by_role("region", name="机器与系统任务表")
    task_scroll = tasks.evaluate("el => { el.scrollTop = 100; return el.scrollTop; }")
    assert task_scroll > 0
    page.locator("#run-detail").evaluate(
        """el => {
            el.closest('#run-selection').addEventListener('animationstart', event => {
                if (event.animationName === 'ui-navigation-enter')
                    el.dataset.pollAnimation = 'true';
            });
            el.addEventListener('transitionrun', event => {
                if (event.propertyName === 'transform' && event.pseudoElement === '::after'
                    && event.target.matches('.run-progress-meter')) {
                    el.dataset.progressTransitions = Number(el.dataset.progressTransitions || 0) + 1;
                }
            });
        }"""
    )
    events.append({"sequence": 81, "time": 1700000000, "message": "新事件 081"})
    store = Store(server.config.policy.state_dir)
    try:
        store.update(job_id, "succeeded")
    finally:
        store.close()
    expect(page.get_by_role("progressbar", name="已结束任务")).to_have_attribute("value", "1")
    expect(page.locator("#run-detail")).to_have_attribute("data-progress-transitions", "1")
    expect(log).to_contain_text("新事件 081")
    expect(log).to_be_focused()
    assert log.evaluate("el => el.scrollTop") == 0
    assert tasks.evaluate("el => el.scrollTop") == task_scroll
    assert page.locator("#run-detail").get_attribute("data-poll-animation") is None
    follow.press("Enter")
    expect(log).to_be_focused()
    assert log.evaluate("el => el.scrollHeight - el.scrollTop - el.clientHeight < 24")
    expect(follow).to_be_visible()
    assert log.bounding_box()["height"] == log_box["height"]

    store = Store(server.config.policy.state_dir)
    try:
        for job in store.jobs(run_id):
            store.update(job["id"], "succeeded")
        store.set_run_status(run_id, "succeeded")
    finally:
        store.close()
    expect(page.locator(".run-identity").get_by_text("成功", exact=True)).to_be_visible()
    assert page.locator("#run-detail").get_attribute("data-progress-transitions") == "1"
    expect(tasks).to_be_visible()
    expect(log).to_be_visible()


@pytest.mark.parametrize(("width", "text_size"), [(1440, 100), (320, 100), (768, 200)])
def test_remote_build_editor_and_failure(browser_page, ui_server, width, text_size):
    from autobench import remote_build

    page, server = browser_page, ui_server
    # Model the Web Crypto restrictions of a LAN HTTP origin.
    page.add_init_script("Object.defineProperty(window.crypto, 'subtle', {value: undefined})")
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server, server.existing)
    page.evaluate(f"document.documentElement.style.fontSize = '{text_size}%'")
    page.get_by_role("tab", name="构建部署").click()
    page.get_by_role("button", name="添加构建服务器").click()
    editor = page.get_by_role("dialog", name="添加构建服务器")
    editor.get_by_label("服务器名称").fill("builder")
    editor.get_by_label("SSH 地址").fill("builder.example")
    editor.get_by_label("SSH 用户名").fill("build")
    editor.get_by_label("认证方式").select_option("key")
    editor.get_by_label("私钥路径").fill("example-key")
    editor.get_by_label("使用 SOCKS5 代理").check()
    editor.get_by_label("代理地址").fill("proxy.example")
    assert editor.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        page.screenshot(path=Path(output) / f"builder-{width}.png", animations="disabled")
    page.route(
        "**/api/build-deploy/probe",
        lambda route: route.fulfill(
            json={
                "python": "3.11",
                "bash": "/bin/bash",
                "root": "/remote/work",
                "free": 2**30,
            }
        ),
    )
    editor.get_by_role("button", name="测试连接").click()
    editor.get_by_text("SSH 和 SFTP 正常", exact=False).wait_for()
    editor.get_by_role("button", name="保存服务器").click()
    page.get_by_role("button", name="添加软件").click()
    editor = page.get_by_role("dialog", name="添加软件")
    editor.get_by_label("软件名称").fill("kernel")
    editor.get_by_label("源码目录").fill(str(server.root))
    method = editor.get_by_label("源码同步方式")
    assert not method.is_visible()
    editor.get_by_label("构建位置").select_option("builder")
    workspace = f"/{remote_build.key(server.existing)}/{remote_build.key('kernel')}/src"
    editor.get_by_text(workspace, exact=False).wait_for()
    assert method.input_value() == "rsync"
    method.select_option("scp")
    assert "包括 .config" in page.locator("#build-sync-help").inner_text()
    method.select_option("git")
    assert "HEAD" in page.locator("#build-sync-help").inner_text()
    editor.get_by_label("额外排除规则").fill("*.o\ntmp")
    editor.get_by_label("构建命令", exact=True).fill("make\nmake modules")
    assert editor.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        page.screenshot(path=Path(output) / f"remote-build-{width}.png", animations="disabled")
    editor.get_by_role("button", name="保存软件").click()
    page.get_by_role("button", name="仅构建").click()
    assert "builder.example" in page.locator("#build-confirm-description").inner_text()
    assert workspace in page.locator("#build-confirm-description").inner_text()
    assert "使用 Git" in page.locator("#build-confirm-description").inner_text()
    assert "HEAD" in page.locator("#build-confirm-description").inner_text()
    assert "重启" not in page.locator("#build-confirm-description").inner_text()
    # No real SSH or compiler commands in browser tests.
    page.route(
        "**/api/build-deploy/run",
        lambda route: route.fulfill(
            json={
                "id": "test",
                "status": "failed",
                "created": time.time(),
                "error": "构建命令失败，退出码 2",
                "details": {
                    "name": "kernel",
                    "phase": "building",
                    "action": "build",
                    "builder": "builder",
                    "host": "builder.example",
                    "outputs": {"building": "compile failed"},
                    "exit_codes": {"building": 2},
                    "log_sizes": {"building": 14},
                },
            }
        ),
    )
    page.get_by_role("button", name="开始执行").click()
    page.get_by_text("compile failed").wait_for()
    assert page.get_by_role("button", name="构建并部署").is_disabled()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.reload()
    page.get_by_role("button", name="编辑软件").click()
    assert page.locator("#build-location").input_value() == "builder"
    assert page.locator("#build-sync-method").input_value() == "git"
    assert page.locator("#build-excludes").input_value() == "*.o\ntmp"
    page.get_by_role("button", name="取消").click()
    page.get_by_role("button", name="编辑服务器").click()
    page.get_by_role("button", name="删除服务器").click()
    page.get_by_text("请先修改引用此服务器的软件", exact=False).wait_for()


@pytest.mark.parametrize(("width", "text_size"), [(1440, 100), (320, 100), (768, 200)])
def test_deploy_file_mappings(browser_page, ui_server, width, text_size):
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server, server.existing)
    page.evaluate(f"document.documentElement.style.fontSize = '{text_size}%'")
    page.get_by_role("tab", name="构建部署").click()
    page.get_by_role("button", name="添加软件").click()
    editor = page.get_by_role("dialog", name="添加软件")
    editor.get_by_label("软件名称").fill("kernel")
    editor.get_by_label("源码目录").fill("/src/kernel")
    editor.get_by_label("目标机器和系统").select_option(label="server01 / os2")
    add = editor.get_by_role("button", name="添加传输项")
    sources = editor.get_by_label("构建端文件或目录")
    targets = editor.get_by_label("测试系统目标目录")
    for source, target in [("modules/lib/modules", "/lib"), ("arch/x86/boot/bzImage", "/boot")]:
        add.click()
        assert sources.last.evaluate("el => el === document.activeElement")
        sources.last.fill(source)
        targets.last.fill(target)
    add.click()
    editor.get_by_role("button", name="移除此传输项").last.click()
    assert sources.count() == 2
    assert editor.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        sources.first.focus()
        page.locator(".deploy-files").evaluate("el => el.scrollIntoView({block: 'start'})")
        page.screenshot(path=Path(output) / f"deploy-files-{width}.png", animations="disabled")
    editor.get_by_role("button", name="保存软件").click()
    page.get_by_role("button", name="仅部署").click()
    confirmation = page.locator("#build-confirm-description")
    assert "modules/lib/modules → /lib" in confirmation.inner_text()
    assert "部署命令" not in confirmation.inner_text()
    page.get_by_role("dialog", name="仅部署").get_by_role("button", name="取消").click()
    page.reload()
    page.get_by_role("button", name="编辑软件").click()
    assert page.get_by_label("测试系统目标目录").last.input_value() == "/boot"
    page.get_by_label("部署命令", exact=True).fill("echo after")
    page.get_by_role("button", name="保存软件").click()
    page.get_by_role("button", name="仅部署").click()
    assert "全部传输成功后，部署命令将在目标测试系统" in confirmation.inner_text()
    assert page.locator("#build-confirm").evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    page.get_by_role("dialog", name="仅部署").get_by_role("button", name="取消").click()
    assert not server.world.events


@pytest.mark.parametrize(("width", "text_size"), [(1440, 100), (320, 100), (768, 200)])
def test_build_deploy_template(browser_page, ui_server, width, text_size):
    from autobench import remote_build

    page, server = browser_page, ui_server
    builder = {"name": "remote", "ssh": {"host": "builder.example", "username": "build"}}
    kernel = {
        "name": "kernel",
        "source_dir": "/src/kernel",
        "builder": "remote",
        "sync_method": "git",
        "excludes": ["*.o", "tmp"],
        "build_command": "make\nmake modules",
        "machine": "server01",
        "system": "os2",
        "deploy_files": [
            {"source": "modules/lib/modules", "target_dir": "/lib"},
            {"source": "arch/x86/boot/bzImage", "target_dir": "/boot"},
        ],
        "deploy_command": "echo installed\necho done",
        "auto_switch": True,
    }
    local = {"name": "glibc", "source_dir": "/src/glibc", "build_command": "make all"}
    path = Path(f"{server.existing}.build-deploy.yaml")
    path.write_text(yaml.safe_dump({"builders": [builder], "software": [kernel, local]}))
    page.set_viewport_size({"width": width, "height": 900})
    ready(page, server, server.existing)
    page.evaluate(f"document.documentElement.style.fontSize = '{text_size}%'")
    page.get_by_role("tab", name="构建部署").click()
    add = page.get_by_role("button", name="添加软件")
    add.click()
    editor = page.get_by_role("dialog", name="添加软件")
    template = editor.get_by_label("配置模板")
    name = editor.get_by_label("软件名称")
    targets = editor.get_by_label("测试系统目标目录")
    assert template.input_value() == ""
    template.select_option("kernel")
    assert name.input_value() == ""
    assert targets.count() == 2
    template.select_option("glibc")
    assert editor.get_by_label("源码目录").input_value() == "/src/glibc"
    assert editor.get_by_label("构建位置").input_value() == ""
    assert editor.get_by_label("目标机器和系统").input_value() == ""
    assert editor.get_by_label("部署命令", exact=True).input_value() == ""
    assert not editor.get_by_role("checkbox").is_checked()
    assert targets.count() == 0
    name.fill("kernel-debug")
    template.select_option("")
    assert editor.get_by_label("源码目录").input_value() == ""
    assert editor.get_by_label("构建命令", exact=True).input_value() == ""
    assert editor.get_by_label("源码同步方式").input_value() == "rsync"
    template.select_option("kernel")
    assert name.input_value() == "kernel-debug"
    assert not editor.get_by_role("button", name="删除软件").is_visible()
    editor.get_by_text(f"/{remote_build.key('kernel-debug')}/src", exact=False).wait_for()
    assert editor.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    if output := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        page.screenshot(path=Path(output) / f"build-template-{width}.png", animations="disabled")
    targets.first.fill("/debug/lib")
    editor.get_by_role("button", name="保存软件").click()
    editor.wait_for(state="hidden")
    original, _, copy = yaml.safe_load(path.read_text())["software"]
    assert original == kernel
    assert copy == dict(
        kernel,
        name="kernel-debug",
        deploy_files=[
            dict(kernel["deploy_files"][0], target_dir="/debug/lib"),
            kernel["deploy_files"][1],
        ],
    )
    page.get_by_role("button", name="编辑软件").click()
    assert page.get_by_label("软件名称").input_value() == "kernel-debug"
    assert not page.get_by_label("配置模板").is_visible()
    page.get_by_role("dialog", name="编辑软件").get_by_role("button", name="取消").click()
    add.click()
    assert template.input_value() == name.input_value() == ""
    assert targets.count() == 0
    assert not server.world.events


def test_build_deploy_blocks_local_script_on_old_backend(browser_page, ui_server):
    page, server = browser_page, ui_server
    item = {
        "name": "kernel",
        "source_dir": "/src/kernel",
        "build_command": "make",
        "machine": "server01",
        "system": "os2",
        "deploy_command": "echo deploy",
    }
    Path(f"{server.existing}.build-deploy.yaml").write_text(yaml.safe_dump({"software": [item]}))

    def old_backend(route):
        response = route.fetch()
        data = response.json()
        del data["deploy_command_host"]
        route.fulfill(response=response, json=data)

    page.route("**/api/build-deploy/load", old_backend)
    ready(page, server, server.existing)
    page.get_by_role("tab", name="构建部署").click()
    page.get_by_role("button", name="仅部署").click()
    page.get_by_text("当前 Web 服务仍在本机执行部署命令", exact=False).wait_for()
    assert not page.locator("#build-confirm").is_visible()
    page.get_by_role("button", name="仅构建").click()
    page.get_by_role("dialog", name="仅构建").wait_for()
    assert not server.world.events


@pytest.mark.parametrize(
    ("width", "text_zoom"), [(1440, 100), (1280, 100), (1920, 100), (320, 100), (768, 200)]
)
def test_performance_engineering(browser_page, ui_server, monkeypatch, width, text_zoom):
    from contextlib import asynccontextmanager

    from playwright.sync_api import expect

    from autobench import services
    from autobench.performance import harness

    async def pending_run(*args, **kwargs):
        kwargs["report"]("正在采集第 1 轮样本")
        await asyncio.Event().wait()

    monkeypatch.setattr(services, "execute_run", pending_run)

    async def ask(settings, prompt):
        assert prompt == "只回答 OK。"
        assert settings.reasoning_effort == "max"
        return "OK"

    @asynccontextmanager
    async def session(
        settings, root, key, dispatch, resume, *, on_question, on_message, on_tool, **kwargs
    ):
        assert settings.reasoning_effort == "max"

        async def run(prompt):
            on_message("先检查**测试环境**，随后采集基线。")
            on_tool(
                key,
                dict(
                    type="tool/call",
                    data=dict(
                        callId="check", name="bash", arguments=dict(description="检查测试环境")
                    ),
                ),
            )
            if width == 1440:
                await dispatch("start_benchmark", dict(request_id="baseline"))
                return "等待采集"
            if "仅分析调度" in prompt:
                return "BLOCKED: 等待补充"
            request = SimpleNamespace(
                request_id="ask-1",
                questions=[
                    dict(
                        id="method", question="优先检查哪个指标？", options=[dict(label="调度延迟")]
                    ),
                    dict(id="context", question="还需注意什么？"),
                ],
            )
            result = await on_question(request, threading.Event())
            assert result["answers"][0]["selected"] == ["调度延迟"]
            assert result["answers"][1]["custom"] == "记录长尾"
            await asyncio.Event().wait()

        yield run

    monkeypatch.setattr(harness, "ask", ask)
    monkeypatch.setattr(harness, "available", lambda: True)
    monkeypatch.setattr(harness, "session", session)
    page, server = browser_page, ui_server
    page.set_viewport_size({"width": width, "height": 950})
    if width == 1280:
        page.emulate_media(color_scheme="dark", reduced_motion="reduce")
    if width == 1920:
        page.emulate_media(forced_colors="active")
    ready(page, server, server.existing)
    page.set_default_timeout(5000)
    page.evaluate(f"document.documentElement.style.fontSize = '{text_zoom}%'")
    page.get_by_role("tab", name="性能工程").click()
    assert_current_page(page, "performance")
    page.get_by_text("暂无优化任务", exact=True).wait_for()
    page.get_by_role("button", name="模型设置").click()
    dialog = page.get_by_role("dialog", name="模型设置")
    effort = dialog.get_by_role("combobox", name="推理等级")
    expect(effort).to_have_value("")
    effort.select_option("max")
    dialog.get_by_label("API Key", exact=True).fill("fixture")
    dialog.get_by_role("button", name="测试连接").click()
    dialog.get_by_text("模型连接成功。").wait_for()
    dialog.get_by_role("button", name="保存设置").click()
    dialog.wait_for(state="hidden")
    page.get_by_role("button", name="模型设置").click()
    expect(effort).to_have_value("max")
    expect(dialog.get_by_label("API Key", exact=True)).to_have_value("")
    dialog.get_by_role("button", name="取消").click()
    dialog.wait_for(state="hidden")
    page.get_by_role("button", name="新建优化任务").click()
    scope = page.get_by_role("tabpanel", name="性能工程")
    scope.get_by_label("任务名称").fill("对比优化")
    expect(scope.get_by_role("button", name="模型设置")).to_have_count(0)
    scope.get_by_label("server01/os1").check()
    scope.get_by_label("server01/os2").check()
    scope.get_by_label("优化目标系统").select_option("server01/os2")
    scope.get_by_label("优化目标", exact=True).fill("单并发综合得分比 os1 提升至少 5%")
    scope.get_by_label("补充资料（可选）").fill("请结合 perf 数据分析。")
    expect(scope.get_by_role("button", name="解析优化目标")).to_have_count(0)
    start = scope.get_by_role("button", name="开始优化")
    start.wait_for()
    assert start.is_disabled()
    page.get_by_role("tab", name="构建部署").click()
    page.get_by_role("tab", name="性能工程").click()
    start.wait_for()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    output = os.getenv("AUTOBENCH_PERFORMANCE_SCREENSHOTS")
    if output:
        page.locator("#notice").wait_for(state="hidden", timeout=7000)
        page.evaluate("window.scrollTo(0, 0)")
        page.screenshot(
            path=Path(output) / f"task-{width}.png", animations="disabled", full_page=True
        )
    scope.get_by_label("我已核对").check()
    start.click()
    scope.get_by_role("button", name="暂停").wait_for()
    remove = scope.get_by_role("button", name="删除优化任务 对比优化")
    expect(remove).to_have_count(0)
    record_filter = scope.get_by_label("筛选工作记录")
    progress = scope.get_by_role("region", name="Agent 最新进展")
    expect(progress).to_contain_text("先检查测试环境，随后采集基线。")
    expect(progress.locator("strong")).to_have_text("测试环境")
    chat = scope.get_by_role("region", name="工作记录会话")
    expect(chat.get_by_text("bash · 检查测试环境", exact=True)).to_be_visible()
    scope.get_by_role("button", name="执行轨迹").click()
    record_filter.select_option("tool")
    options = check_single_line_options(page, record_filter)
    assert "工具调用" in options.all_text_contents()
    if screenshots := os.getenv("AUTOBENCH_UI_SCREENSHOTS"):
        page.evaluate("""() => Promise.all(document.getAnimations()
            .filter(animation => animation.effect.getTiming().iterations !== Infinity)
            .map(animation => animation.finished.catch(() => {})))""")
        page.screenshot(
            path=Path(screenshots) / f"work-record-filter-{width}.png", animations="disabled"
        )
    page.keyboard.press("Escape")
    expect(record_filter).to_have_value("tool")
    record_filter.select_option("agent")
    expect(scope.locator('article[data-kind="agent"]')).to_have_count(1)
    record_filter.select_option(label="注入提示词")
    expect(progress).to_be_visible()
    if output:
        progress.screenshot(path=Path(output) / f"progress-{width}.png", animations="disabled")
    first_prompt = scope.locator('article[data-kind="prompt"]').filter(has_text="初始上下文")
    expect(first_prompt).to_be_visible()
    expect(first_prompt.locator("pre")).to_have_count(0)
    first_prompt.locator("summary").focus()
    page.keyboard.press("Enter")
    expect(first_prompt.locator("pre")).to_contain_text("请结合 perf 数据分析。")
    expect(first_prompt.locator("pre")).to_contain_text("AutoBench 性能工程师")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    record_filter.select_option("")
    scope.get_by_role("button", name="会话", exact=True).click()
    if width == 1440:
        expect(progress).to_contain_text("正在执行 start_benchmark")
        expect(progress).to_contain_text("正在采集第 1 轮样本")
        expect(chat.get_by_text("执行中", exact=True)).to_be_visible()
    else:
        submit = scope.get_by_role("button", name="提交回答")
        submit.click()
        scope.get_by_text("请逐项回答问题。", exact=True).wait_for()
        scope.get_by_label("选择回答").select_option("调度延迟")
        scope.get_by_label("填写回答", exact=True).fill("记录长尾")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        submit.click()
        expect(submit).not_to_be_attached()
    guidance = scope.get_by_label("向 Agent 补充信息")
    send = scope.get_by_role("button", name="发送消息")
    guidance.fill("仅分析调度")
    expect(send).to_have_text("")
    expect(send.locator("svg")).to_be_visible()
    box, arrow = guidance.bounding_box(), send.bounding_box()
    assert box["x"] + box["width"] / 2 < arrow["x"]
    assert arrow["x"] + arrow["width"] < box["x"] + box["width"]
    assert box["y"] < arrow["y"]
    assert arrow["y"] + arrow["height"] < box["y"] + box["height"]
    send.click()
    expect(guidance).to_have_value("")
    scope.get_by_role("button", name="暂停").click()
    scope.get_by_role("button", name="继续优化").wait_for(timeout=8000)
    if width == 1440:
        scope.get_by_text("测试调度已暂停，已提交的远端作业可能仍在运行。", exact=False).wait_for()
    scope.get_by_label("我已核对").check()
    scope.get_by_role("button", name="继续优化").click()
    if width == 1440:
        expect(progress).to_contain_text("正在执行 start_benchmark")
    else:
        scope.get_by_text("受阻", exact=True).first.wait_for(timeout=9000)
        expect(progress).to_contain_text("等待补充")
        scope.get_by_role("button", name="执行轨迹").click()
        record_filter.select_option("prompt")
        latest_prompt = scope.locator('article[data-kind="prompt"]').last
        latest_prompt.locator("summary").click()
        expect(latest_prompt.locator("pre")).to_contain_text("仅分析调度")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if output:
        page.evaluate("window.scrollTo(0, 0)")
        page.screenshot(
            path=Path(output) / f"detail-{width}.png", animations="disabled", full_page=True
        )
    scope.get_by_role("button", name="停止").click()
    scope.get_by_text("已停止", exact=True).first.wait_for()
    confirm = page.get_by_role("dialog", name="删除优化任务")
    remove.click()
    expect(confirm.get_by_role("button", name="取消")).to_be_focused()
    expect(confirm).to_contain_text("对比优化")
    page.keyboard.press("Escape")
    expect(remove).to_be_focused()
    scope.get_by_role("button", name="返回任务列表").click()
    scope.get_by_role("button", name="对比优化", exact=True).wait_for()
    remove.click()
    expect(confirm).to_contain_text("正式运行记录会保留")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if output:
        page.screenshot(path=Path(output) / f"delete-{width}.png", animations="disabled")
    if width == 1440:
        confirm.get_by_role("button", name="取消").click()
        scope.get_by_role("button", name="对比优化", exact=True).click()
        remove.click()
    confirm.get_by_role("button", name="删除任务").click()
    scope.get_by_text("暂无优化任务", exact=True).wait_for()
    expect(scope.get_by_role("button", name="新建优化任务")).to_be_focused()
    page.reload()
    page.get_by_text("暂无优化任务", exact=True).wait_for()


def test_performance_query_history(browser_page, ui_server, monkeypatch):
    from contextlib import asynccontextmanager

    from playwright.sync_api import expect
    from test_performance import complete

    from autobench.performance import harness
    from autobench.performance.store import Journal, Settings
    from autobench.storage import Store

    page, server = browser_page, ui_server
    state = server.config.policy.state_dir
    with closing(Store(state)) as store:
        initial = store.create(server.config)
        complete(store, initial)
    Journal(state).settings(Settings(api_key="fixture"), save=True)
    systems = ["server01/os1", "server01/os2"]

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def run(prompt):
            for current in (True, False):
                for system in systems:
                    await dispatch("get_performance_data", dict(system=system, current=current))
            return "BLOCKED: 已读取基线"

        yield run

    monkeypatch.setattr(harness, "available", lambda: True)
    monkeypatch.setattr(harness, "session", session)
    ready(page, server, server.existing)
    page.get_by_role("tab", name="性能工程").click()
    page.get_by_role("button", name="新建优化任务").click()
    scope = page.get_by_role("tabpanel", name="性能工程")
    scope.get_by_label("初始性能数据").select_option(initial)
    for system in systems:
        scope.get_by_label(system).check()
    scope.get_by_label("优化目标系统").select_option(systems[0])
    scope.get_by_label("优化目标", exact=True).fill("对比初始成绩")
    scope.get_by_label("我已核对").check()
    scope.get_by_role("button", name="开始优化").click()
    chat = scope.get_by_role("region", name="工作记录会话")
    rejected = chat.locator("summary").filter(has_text="读取性能数据 · 正式复测")
    expect(rejected).to_have_count(2)
    expect(rejected.first).to_contain_text("current=false")
    expect(rejected.last).to_contain_text("对照系统")
    baselines = chat.locator("summary").filter(has_text="读取性能数据 · 历史基线")
    expect(baselines).to_have_count(2)
    for index, system in enumerate(systems):
        lookup = baselines.nth(index)
        expect(lookup).to_contain_text(system)
        expect(lookup).to_contain_text(initial)
        expect(lookup).to_contain_text("项指标")
        expect(lookup).to_contain_text("已完成")
    scope.get_by_role("button", name="执行轨迹").click()
    scope.get_by_label("筛选工作记录").select_option("query")
    trace = scope.get_by_role("region", name="执行轨迹")
    expect(trace.get_by_role("article")).to_have_count(4)
    trace.locator("summary:visible").last.click()
    expect(trace.locator("pre:visible")).to_contain_text('"current": false')
    expect(trace.locator("pre:visible")).not_to_contain_text('"scores"')


def test_performance_workspace_scrolls_inside_columns(browser_page, ui_server, monkeypatch):
    from playwright.sync_api import expect

    from autobench.performance import goals, harness
    from autobench.performance.store import Journal, Settings

    page, server = browser_page, ui_server
    monkeypatch.setattr(harness, "available", lambda: True)
    journal = Journal(server.config.policy.state_dir)
    journal.settings(Settings(api_key="fixture"), save=True)
    spec = goals.TaskSpec(
        path=str(server.existing),
        revision="a" * 64,
        name="文件复制性能",
        systems=["server01/os1"],
        target="server01/os1",
        benchmark="ub",
        goal="核对测试配置。" * 150,
    )
    task = journal.new(spec, "old")
    with journal.connect() as db:
        original = journal.record(task, "memory", dict(category="待验证假设", text="早期假设"), db)
        journal.record(
            task,
            "memory",
            dict(
                category="待验证假设",
                text="迁移分析否定原假设",
                status="refuted",
                memory_id=original,
                supersedes=original,
            ),
            db,
        )
        for i in range(55):
            journal.record(task, "agent", f"核对第 {i} 组配置", db)
            journal.record(task, "memory", dict(category="环境事实", text=str(i)), db)
        for _ in range(3):
            journal.record(task, "memory", dict(category="失败经验", text="重复报错"), db)
        journal.record(task, "run", "2026-12-15_10-23-29", db)
    task.update(status="stopped")
    journal.save(task)

    page.emulate_media(reduced_motion="reduce")
    page.set_viewport_size({"width": 1920, "height": 900})
    ready(page, server, server.existing)
    config = page.locator(".config-workspace").bounding_box()
    page.get_by_role("tab", name="性能工程").click()
    page.get_by_role("button", name=spec.name, exact=True).click()
    page.get_by_role("heading", name="正式运行").wait_for()
    work = page.locator(".perf-work")
    back = work.locator(".perf-summary").get_by_role("button", name="返回任务列表")
    assert back.is_visible()
    assert page.get_by_role("button", name="模型设置").count() == 0
    assert work.bounding_box()["x"] == config["x"]
    assert work.bounding_box()["width"] == config["width"]
    chat = page.get_by_role("region", name="工作记录会话")
    memory = page.locator(".perf-side > .panel").filter(has_text="Agent 记忆")
    notes = memory.locator(".perf-notes")
    expect(notes.get_by_text("失败经验 · 3 次", exact=True)).to_be_visible()
    for width, height in [(1920, 900), (1280, 720), (1080, 1834)]:
        page.set_viewport_size({"width": width, "height": height})
        left, center, right = [column.bounding_box() for column in work.locator(":scope > *").all()]
        content_top = page.locator("#performance-content").bounding_box()["y"]
        assert left["y"] == center["y"] == right["y"] == content_top
        assert left["x"] + left["width"] < center["x"]
        assert center["x"] + center["width"] < right["x"]
        assert center["y"] + center["height"] <= height
        # A stopped task has no composer, so the stream should reach the panel's bottom padding.
        stream = chat.bounding_box()
        assert center["y"] + center["height"] - (stream["y"] + stream["height"]) < 32
        assert page.evaluate("document.documentElement.scrollHeight <= innerHeight")
        assert page.locator("#performance-view").evaluate("e => e.scrollHeight === e.clientHeight")
        chat.evaluate("e => e.scrollTop = 0")
        notes.evaluate("e => e.scrollTop = e.scrollHeight")
        assert notes.evaluate("e => e.scrollTop > 0")
        assert chat.evaluate("e => e.scrollTop === 0")
        page.get_by_role("button", name="回到底部").click()
        assert chat.evaluate("e => e.scrollTop > 0")
        assert notes.evaluate("e => e.scrollTop > 0")
        assert page.evaluate("window.scrollY === 0")
    memory.get_by_role("button", name="加载较早记忆").click()
    expect(notes.get_by_text("假设已证伪", exact=True)).to_be_visible()
    scope = memory.get_by_label("筛选 Agent 记忆")
    scope.select_option("focus")
    expect(notes.locator("details")).to_have_count(4)
    scope.select_option("history")
    memory.get_by_label("搜索记忆内容").fill("早期假设")
    notes.get_by_text("已被 #", exact=False).click()
    expect(notes.locator("pre")).to_have_text("早期假设")
    back.click()
    page.get_by_role("button", name=spec.name, exact=True).wait_for()
    assert page.get_by_role("button", name="模型设置").is_visible()


def test_performance_task_reload(browser_page, ui_server):
    from playwright.sync_api import expect

    from autobench.performance import goals
    from autobench.performance.store import Journal

    page, server = browser_page, ui_server
    journal = Journal(server.config.policy.state_dir)
    spec = goals.TaskSpec(
        path=str(server.existing),
        revision="a" * 64,
        name="刷新后恢复的任务",
        systems=["server01/os1"],
        target="server01/os1",
        benchmark="ub",
        goal="核对测试配置。",
    )
    task = journal.new(spec, "old")
    task.update(status="stopped")
    journal.save(task)
    ready(page, server, server.existing)
    page.get_by_role("tab", name="性能工程").click()
    link = page.get_by_role("button", name=spec.name, exact=True)
    title = page.get_by_role("heading", name=spec.name, exact=True)
    link.click()
    page.reload()
    expect(title).to_be_visible()
    page.get_by_role("button", name="返回任务列表").click()
    expect(link).to_be_visible()
    page.reload()
    expect(link).to_be_visible()

    link.click()
    expect(title).to_be_visible()
    journal.delete(task["id"], spec.path, task["updated"])
    page.reload()
    expect(page.get_by_text("暂无优化任务", exact=True)).to_be_visible()


def test_performance_conversation(browser_page, ui_server, monkeypatch):
    from playwright.sync_api import expect

    from autobench.performance import goals, harness
    from autobench.performance.store import Journal, Settings

    page, server = browser_page, ui_server
    monkeypatch.setattr(harness, "available", lambda: True)
    journal = Journal(server.config.policy.state_dir)
    journal.settings(Settings(api_key="fixture"), save=True)
    spec = goals.TaskSpec(
        path=str(server.existing),
        revision="a" * 64,
        name="内核配置对比",
        systems=["server01/os1", "server01/os2"],
        target="server01/os2",
        benchmark="ub",
        goal="对比两个系统的内核配置",
    )
    task = journal.new(spec, "old")
    with journal.connect() as db:

        def record(kind, body):
            journal.record(task, kind, body, db)

        record("message", "请先核对运行内核的配置。")
        record("agent", "正在核对 **内核配置**，先检查 `/boot`。")
        params = dict(
            system=spec.target, description="对比运行内核配置", command="ls /boot/config-*"
        )
        ssh = dict(id="shell", tool="ssh_exec", params=params)
        record("tool", ssh)
        record("progress", dict(phase="checking"))
        native = dict(id="file", tool="read", origin="Harness")
        record("tool", dict(**native, params=dict(path="README.md")))
        record("progress", dict(phase="connecting"))
        record("result", dict(**native, status="completed"))
        record("progress", dict(phase="executing"))
        record("memory", dict(category="失败经验", text="不要重复显示失败经验"))
        diagnostic = dict(
            operation_id="shell",
            system=spec.target,
            description=params["description"],
            attempts=1,
            status="failed",
            detail="FileNotFoundError: missing config",
        )
        record(
            "result",
            dict(**ssh, status="failed", error="文件不存在", exit_code=2, diagnostic=diagnostic),
        )
        record(
            "memory",
            dict(
                category="诊断处理",
                text=dict(
                    **diagnostic,
                    outcome="deferred",
                    reason="下次启动后补采",
                ),
            ),
        )
        task["pending_diagnostics"] = {"shell": dict(diagnostic, deferred_reason="下次启动后补采")}
        record(
            "result",
            dict(
                tool="ssh_exec",
                id="masked",
                status="completed",
                instruction="请回读核对实际值",
                result=dict(output="echo: write error: Invalid argument", exit_code=0),
            ),
        )
        record(
            "result",
            dict(
                tool="run_configuration_experiment",
                id="trial",
                params=dict(comparison="两侧配置一致", hypothesis="迁移过多", evidence="迁移计数上升"),
                status="failed",
                error="恢复后回读与预期值不符",
                result=dict(
                    verified=False, restored=False, restore_check=dict(exit_code=0, output="unexpected")
                ),
            ),
        )
        record("agent", "改用 `/proc/config.gz` 导出配置。")
        for i, description in enumerate(["导出内核配置", "读取调度参数", "检查文件系统"]):
            call = dict(
                id=str(i), tool="ssh_exec", params=dict(system=spec.target, description=description)
            )
            record("tool", call)
            record(
                "result", dict(**call, status="completed", result=dict(output="<b>配置数据</b>"))
            )
        record("agent", "已完成对比。\n\n| 配置项 | 当前值 |\n| --- | --- |\n| CONFIG_HZ | 250 |")
    task.update(status="stopped")
    journal.save(task)
    ready(page, server, server.existing)
    page.get_by_role("tab", name="性能工程").click()
    page.get_by_role("button", name=spec.name, exact=True).click()
    chat = page.get_by_role("region", name="工作记录会话")
    expect(chat.get_by_text("请先核对运行内核的配置。")).to_be_visible()
    expect(chat.locator("strong").get_by_text("内核配置", exact=True)).to_be_visible()
    expect(chat.get_by_role("cell", name="CONFIG_HZ")).to_be_visible()
    progress = page.get_by_role("region", name="Agent 最新进展")
    expect(progress.get_by_role("cell", name="CONFIG_HZ")).to_be_visible()
    expect(chat).not_to_contain_text("不要重复显示失败经验")
    failed = chat.locator("details.perf-operation").filter(has_text="对比运行内核配置")
    expect(failed).to_have_count(1)
    expect(failed).to_contain_text(spec.target)
    expect(failed).to_contain_text("文件不存在")
    expect(failed).to_contain_text("FileNotFoundError: missing config")
    expect(chat.get_by_text("诊断已延期", exact=True)).to_be_visible()
    page.get_by_text("诊断待办 · 1 项", exact=True).click()
    expect(page.locator(".perf-summary").get_by_text("下次启动后补采", exact=True)).to_be_visible()
    expect(chat).not_to_contain_text("checking")
    chat.get_by_text("需核查", exact=True).click()
    expect(chat.get_by_text("请回读核对实际值", exact=True)).to_be_visible()
    chat.get_by_text("配置对照实验 · 迁移过多", exact=True).click()
    expect(chat.get_by_text("未确认恢复", exact=True)).to_be_visible()
    expect(chat.get_by_text("两侧配置一致", exact=True)).to_be_visible()
    expect(chat.get_by_text("迁移计数上升", exact=True)).to_be_visible()
    expect(chat.get_by_text("unexpected", exact=True)).to_be_visible()
    if output := os.getenv("AUTOBENCH_PERFORMANCE_SCREENSHOTS"):
        page.set_viewport_size({"width": 1440, "height": 1250})
        page.mouse.move(0, 0)
        chat.evaluate("(el) => el.scrollTop = el.scrollHeight")
        chat.locator("xpath=..").screenshot(
            path=Path(output) / "conversation.png", animations="disabled"
        )
    failed.locator("summary").first.click()
    expect(failed.get_by_role("listitem")).to_have_count(3)
    expect(failed).to_contain_text("核验系统")
    expect(failed).to_contain_text("连接机器")
    expect(failed).to_contain_text("执行命令")
    expect(failed).to_contain_text(params["command"])
    expect(failed).not_to_contain_text("README.md")
    if output:
        page.mouse.move(0, 0)
        chat.evaluate("(el) => el.scrollTop = el.scrollHeight")
        chat.locator("xpath=..").screenshot(
            path=Path(output) / "conversation-expanded.png", animations="disabled"
        )
    chat.get_by_text("已完成 3 项操作", exact=False).click()
    chat.get_by_text("远程命令 · 导出内核配置", exact=True).click()
    expect(chat.get_by_text("<b>配置数据</b>", exact=True)).to_be_visible()
    expect(chat.locator("b")).to_have_count(0)
    page.get_by_role("button", name="执行轨迹").click()
    page.get_by_label("筛选工作记录").select_option("progress")
    expect(page.get_by_role("region", name="执行轨迹").get_by_role("article")).to_have_count(3)
    page.get_by_role("button", name="会话", exact=True).click()
    expect(failed.get_by_text(params["command"], exact=True)).to_be_visible()


@pytest.mark.parametrize(("width", "zoom"), [(1440, 100), (320, 100), (768, 200)])
def test_performance_task_template(browser_page, ui_server, monkeypatch, width, zoom):
    from contextlib import asynccontextmanager

    from playwright.sync_api import expect
    from test_history import completed_run

    from autobench.performance import goals, harness
    from autobench.performance.store import Journal, Settings
    from autobench.storage import Store

    page, server = browser_page, ui_server
    state = server.config.policy.state_dir
    with closing(Store(state)) as store:
        run_id, _ = completed_run(store, server.config)
    item = dict(
        name="kernel",
        source_dir="/src/kernel",
        machine="server01",
        system="os2",
        build_command="make",
        deploy_command="echo deploy",
    )
    software = [item, dict(item, name="glibc")]
    Path(f"{server.existing}.build-deploy.yaml").write_text(yaml.safe_dump({"software": software}))
    journal = Journal(state)
    journal.settings(Settings(api_key="fixture"), save=True)
    spec = goals.TaskSpec(
        path=str(server.existing),
        revision="a" * 64,
        name="综合性能优化",
        systems=["server01/os1", "server01/os2"],
        target="server01/os2",
        benchmark="ub",
        software=["kernel"],
        software_revision="b" * 64,
        initial=run_id,
        goal="单并发综合得分提高 5%",
        context="请结合火焰图分析。",
    )
    original = journal.new(spec, "old")
    if width == 1440:
        with journal.connect() as db:
            journal.record(
                original,
                "prompt",
                dict(phase="collection", reasons=["initial"], text="<b>首次注入</b>"),
                db,
            )
            call = dict(id="baseline", tool="start_benchmark")
            journal.record(original, "tool", dict(**call, params=dict(description="运行基线")), db)
            for _ in range(105):
                journal.record(original, "log", "测试日志", db)
            journal.record(original, "result", dict(**call, status="completed"), db)
    assessment = dict(
        run_id=run_id,
        iteration=4,
        achieved=False,
        reason="单并发综合得分提升 3%，尚未达到 5% 的目标。",
    )
    original.update(status="stopped", phase="analysis", iteration=4, assessment=assessment)
    journal.save(original, "iteration", assessment)
    config_only = journal.new(
        spec.model_copy(
            update=dict(name="纯配置", target="server01/os1", software=[], software_revision=None)
        ),
        "old",
    )
    obsolete = journal.new(
        spec.model_copy(
            update=dict(
                name="旧测试",
                systems=["server01/os1", "server01/removed"],
                target="server01/removed",
                benchmark="old-method",
                initial="2000-01-01_00-00-00",
            )
        ),
        "old",
    )

    @asynccontextmanager
    async def session(settings, root, key, dispatch, resume, **kwargs):
        async def agent(prompt):
            return "BLOCKED: 新任务"

        yield agent

    monkeypatch.setattr(harness, "available", lambda: True)
    monkeypatch.setattr(harness, "session", session)
    page.set_viewport_size({"width": width, "height": 950})
    ready(page, server, server.existing)
    page.evaluate(f"document.documentElement.style.fontSize = '{zoom}%'")
    page.get_by_role("tab", name="性能工程").click()
    page.get_by_role("button", name=spec.name, exact=True).click()
    expect(page.get_by_text(assessment["reason"], exact=True).first).to_be_visible()
    expect(page.get_by_role("button", name=run_id, exact=True)).to_have_count(1)
    if width == 1440:
        page.get_by_role("button", name="执行轨迹").click()
        record_filter = page.get_by_label("筛选工作记录")
        record_filter.select_option("prompt")
        entry = page.locator('article[data-kind="prompt"]')
        entry.locator("summary").click()
        expect(entry.locator("pre")).to_have_text("<b>首次注入</b>")
        record_filter.select_option("")
        page.get_by_role("button", name="加载较早记录").click()
        expect(entry).to_have_count(1)
        page.get_by_role("button", name="会话", exact=True).click()
        chat = page.get_by_role("region", name="工作记录会话")
        expect(chat.locator("details.perf-operation")).to_have_count(1)
        chat.get_by_text("正式测试 · 运行基线").click()
        expect(chat.locator("pre")).to_have_text("\n".join(["测试日志"] * 105))
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if output := os.getenv("AUTOBENCH_PERFORMANCE_SCREENSHOTS"):
        page.evaluate("window.scrollTo(0, 0)")
        page.screenshot(
            path=Path(output) / f"assessment-{width}.png", full_page=True, animations="disabled"
        )
    page.get_by_role("button", name="返回任务列表").click()
    page.get_by_role("button", name="新建优化任务").click()
    scope = page.get_by_role("tabpanel", name="性能工程")
    template = scope.get_by_label("配置模板（可选）")
    start = scope.get_by_role("button", name="开始优化")
    name = scope.get_by_label("任务名称")
    name.fill("第二次优化")
    kernel = scope.get_by_role("checkbox", name="kernel", exact=True)
    glibc = scope.get_by_role("checkbox", name="glibc", exact=True)
    inactive = scope.get_by_role("checkbox", name="kernel（部署到 server01/os2）")
    template.click()
    template.locator(f'option[value="{original["id"]}"]').click()
    expect(kernel).to_be_visible()
    expect(kernel).to_be_checked()
    expect(glibc).to_be_visible()
    expect(glibc).not_to_be_checked()
    template.select_option(config_only["id"])
    expect(scope.get_by_label("优化目标系统")).to_have_value("server01/os1")
    expect(inactive).to_be_visible()
    expect(inactive).to_be_disabled()
    expect(inactive).not_to_be_checked()
    expect(scope.get_by_text("当前没有部署到 server01/os1 的软件。", exact=False)).to_be_visible()
    if output := os.getenv("AUTOBENCH_PERFORMANCE_SCREENSHOTS"):
        page.evaluate("window.scrollTo(0, 0)")
        page.screenshot(
            path=Path(output) / f"targets-{width}.png", full_page=True, animations="disabled"
        )
    scope.get_by_label("优化目标系统").select_option("server01/os2")
    expect(kernel).to_be_visible()
    expect(kernel).to_be_enabled()
    expect(kernel).not_to_be_checked()
    expect(glibc).to_be_visible()
    glibc.check()
    scope.get_by_label("优化目标系统").select_option("server01/os1")
    expect(scope.get_by_role("checkbox", name="glibc（部署到 server01/os2）")).not_to_be_checked()
    template.select_option(obsolete["id"])
    expect(scope.get_by_role("status").filter(has_text="以下配置")).to_contain_text("old-method")
    expect(scope.get_by_label("优化目标系统")).to_have_value("")
    expect(start).to_have_count(0)
    template.select_option(original["id"])
    expect(start).to_be_disabled()
    expect(name).to_have_value("第二次优化")
    expect(scope.get_by_label("初始性能数据")).to_have_value(run_id)
    expect(scope.get_by_role("checkbox", name="server01/os1")).to_be_checked()
    expect(scope.get_by_role("checkbox", name="server01/os2")).to_be_checked()
    expect(scope.get_by_label("优化目标系统")).to_have_value(spec.target)
    expect(scope.get_by_label("测试方法")).to_have_value("ub")
    expect(kernel).to_be_visible()
    expect(kernel).to_be_checked()
    expect(scope.get_by_text("确认执行权限", exact=True)).to_be_visible()
    expect(scope.get_by_text("AutoBench 会自动重启并切换系统", exact=False)).to_be_visible()
    expect(scope.get_by_label("补充资料（可选）")).to_have_value(spec.context)
    expect(scope.get_by_label("优化目标", exact=True)).to_have_value(spec.goal)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if output := os.getenv("AUTOBENCH_PERFORMANCE_SCREENSHOTS"):
        page.screenshot(path=Path(output) / f"template-{width}.png", full_page=True)
    scope.get_by_label("我已核对").check()
    scope.get_by_label("优化目标", exact=True).fill("改用新目标")
    expect(start).to_be_disabled()
    template.select_option("")
    expect(scope.get_by_label("优化目标", exact=True)).to_have_value("")
    expect(scope.get_by_role("checkbox", name="server01/os1")).not_to_be_checked()
    expect(inactive).to_be_disabled()
    template.select_option(original["id"])
    expect(kernel).to_be_visible()
    expect(kernel).to_be_checked()
    expect(start).to_be_disabled()
    scope.get_by_label("我已核对").check()
    scope.get_by_label("优化目标", exact=True).fill("与 os1 持平，允许 1% 误差")
    expect(start).to_be_disabled()
    scope.get_by_label("我已核对").check()
    start.click()
    scope.get_by_text("受阻", exact=True).first.wait_for(timeout=8000)
    tasks = journal.tasks(str(server.existing))
    assert len(tasks) == 4 and journal.load(original["id"]) == original
    created = tasks[0]
    assert created["id"] != original["id"] and created["iteration"] == 0
    assert created["spec"]["goal"] == "与 os1 持平，允许 1% 误差"
    assert "conditions" not in created["spec"]
    assert created["spec"]["name"] == "第二次优化"
    assert created["spec"]["software"] == ["kernel"]
    assert created["spec"]["software_revision"] != spec.software_revision
    assert created["spec"]["initial"] == run_id and not server.world.events
