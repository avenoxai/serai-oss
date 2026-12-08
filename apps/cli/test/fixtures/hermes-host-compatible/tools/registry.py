"""Minimal import-closure support for the reviewed Hermes seam fixture."""


class _Registry:
    def register(self, *_args, **_kwargs):
        return None


registry = _Registry()


def tool_error(message):
    return {"error": message}
