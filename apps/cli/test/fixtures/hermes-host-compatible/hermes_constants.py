"""Minimal import-closure support for the reviewed Hermes seam fixture."""

from pathlib import Path


def get_hermes_home():
    return Path.home() / ".hermes"


def display_hermes_home():
    return str(get_hermes_home())


def get_default_hermes_root():
    return get_hermes_home()
