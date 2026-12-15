"""The remote helpers must stay runnable on the oldest target Python (3.8).

Both scripts are copied to target/build hosts that only guarantee Python 3.8 and
the standard library, so this module statically rejects newer syntax and newer
runtime-evaluated typing constructs.
"""

import ast
import sys

import pytest
from conftest import BUILD_WORKER_PATH, REMOTE_RUNNER_PATH, bw, rr

SCRIPTS = [
    pytest.param(REMOTE_RUNNER_PATH, id="remote_runner"),
    pytest.param(BUILD_WORKER_PATH, id="build_worker"),
]

# PEP 585 builtin generics and PEP 604 unions are evaluated at import time on
# 3.8 and raise TypeError, even though ast.parse(feature_version=(3, 8)) does
# not reject them.
GENERIC_BUILTINS = {"list", "dict", "set", "tuple", "frozenset", "type"}

# ``sys.stdlib_module_names`` only exists on 3.10+, so keep a fallback for the
# unlikely case of running the suite itself on an older interpreter.
STDLIB = set(getattr(sys, "stdlib_module_names", ())) | set(sys.builtin_module_names)


def annotations(tree):
    for node in ast.walk(tree):
        if isinstance(node, ast.AnnAssign):
            yield node.annotation
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            arguments = node.args
            for argument in (
                *arguments.posonlyargs,
                *arguments.args,
                *arguments.kwonlyargs,
                arguments.vararg,
                arguments.kwarg,
            ):
                if argument is not None and argument.annotation is not None:
                    yield argument.annotation
            if node.returns is not None:
                yield node.returns


@pytest.mark.parametrize("path", SCRIPTS)
def test_scripts_parse_with_python38_grammar(path):
    source = path.read_text()
    ast.parse(source, filename=str(path), feature_version=(3, 8))


@pytest.mark.parametrize("path", SCRIPTS)
def test_scripts_avoid_python39_typing_constructs(path):
    tree = ast.parse(path.read_text(), filename=str(path))
    offenders = []
    for annotation in annotations(tree):
        for node in ast.walk(annotation):
            if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name):
                if node.value.id in GENERIC_BUILTINS:
                    offenders.append("PEP 585 generic %s[...]" % node.value.id)
            if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
                offenders.append("PEP 604 union with |")
    assert offenders == []


@pytest.mark.parametrize("path", SCRIPTS)
def test_scripts_only_import_the_standard_library(path):
    tree = ast.parse(path.read_text(), filename=str(path))
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            assert node.level == 0, "remote helpers cannot use relative imports"
            imported.add((node.module or "").split(".")[0])
    third_party = sorted(name for name in imported if name not in STDLIB)
    assert third_party == []


@pytest.mark.parametrize("path", SCRIPTS)
def test_scripts_do_not_import_the_retired_control_plane(path):
    tree = ast.parse(path.read_text(), filename=str(path))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert alias.name.split(".")[0] != "autobench"
        elif isinstance(node, ast.ImportFrom):
            assert (node.module or "").split(".")[0] != "autobench"


def test_helpers_load_from_remote_directory():
    assert rr.__file__ == str(REMOTE_RUNNER_PATH)
    assert bw.__file__ == str(BUILD_WORKER_PATH)
    assert rr.__file__ != bw.__file__
