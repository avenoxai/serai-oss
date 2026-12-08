"""Minimal import-closure support for the reviewed Hermes seam fixture."""


def atomic_replace(_source, _destination):
    return None


def atomic_json_write(_path, _value):
    return None


def env_var_enabled(_name, default=False):
    return default


def fast_safe_load(_path, default=None):
    return default


def is_truthy_value(value):
    return bool(value)
