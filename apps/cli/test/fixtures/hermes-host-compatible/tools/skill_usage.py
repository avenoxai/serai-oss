STATE_ACTIVE = "active"
STATE_STALE = "stale"
STATE_ARCHIVED = "archived"


def agent_created_report():
    return []


def archive_skill(_name):
    return True


def set_state(_name, _state):
    return None


def seed_record_if_missing(_name):
    return None


def bump_patch(_name):
    return None


def forget(_name):
    return None


def mark_agent_created(_name):
    return None
