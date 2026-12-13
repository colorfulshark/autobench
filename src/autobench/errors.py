class AutoBenchError(Exception):
    """A user-facing failure which must not disclose authentication material."""


class ConfigurationFieldError(ValueError):
    """A configuration problem with a stable location for visual editors."""

    def __init__(self, message: str, path: list, code: str = "configuration"):
        super().__init__(message)
        self.path = path
        self.code = code


class ConnectionLost(AutoBenchError):
    pass


class AuthenticationFailed(AutoBenchError):
    pass


class RemoteError(AutoBenchError):
    pass


class TargetMismatch(RemoteError):
    """The target check failed before any command or deployment on the test system."""

    def __init__(self):
        super().__init__("当前系统与目标系统不匹配，请切换系统或启用自动重启")


class UncertainSubmission(AutoBenchError):
    pass


class Paused(AutoBenchError):
    pass


class ChecksumError(AutoBenchError):
    pass
