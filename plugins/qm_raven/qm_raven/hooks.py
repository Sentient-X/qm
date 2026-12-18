app_name = "qm_raven"
app_title = "QM Raven"
app_publisher = "QM Raven maintainers"
app_description = "Raven chat and read-only ERP tools for QM"
app_email = ""
app_license = "MIT"
required_apps = ["raven"]

doc_events = {
    "Raven Message": {"on_update": "qm_raven.events.message", "on_trash": "qm_raven.events.message"},
    "Raven Message Reaction": {"after_insert": "qm_raven.events.reaction"},
}
raven_message_reaction_after_delete = ["qm_raven.events.reaction_removed"]
auth_hooks = ["qm_raven.auth.restrict_access"]

scheduler_events = {"all": ["qm_raven.events.retry_pending"]}
