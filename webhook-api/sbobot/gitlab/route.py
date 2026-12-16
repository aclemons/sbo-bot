import os
from typing import TYPE_CHECKING, Annotated, Any

import structlog
from fastapi import APIRouter, Depends, Response, status
from fastapi.routing import APIRoute
from gitlab.exceptions import GitlabError

from sbobot.deps import (
    get_aiohttp_session,
    get_gitlab,
    get_gitlab_payload_parser,
    get_jenkins_configuration,
)
from sbobot.gitlab.auth import auth
from sbobot.jenkins import (
    JenkinsRequestError,
    build_failure_comment,
    parse_alert_users,
    schedule_builds,
)
from sbobot.permissions import is_command_authorised

if TYPE_CHECKING:
    import gitlab
    from aiohttp import ClientSession

    from sbobot.config import JenkinsConfiguration
    from sbobot.parser import PayloadParserProtocol

router = APIRouter(tags=["webhook"], route_class=APIRoute)

ALLOWED_COMMENTATORS = (os.environ.get("GITLAB_ADMINS") or "").split(",")
ALLOWED_CONTRIBUTORS = (os.environ.get("GITLAB_CONTRIBUTORS") or "").split(",")
JENKINS_ALERT_USERS = parse_alert_users(os.environ.get("GITLAB_JENKINS_ALERT_USERS"))

log = structlog.get_logger()


@router.post(
    "/gitlab/webhook",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(auth)],
)
async def gitlab_webhook(
    payload: dict[str, Any],
    gitlab: Annotated["gitlab.Gitlab", Depends(get_gitlab)],
    http_client: Annotated["ClientSession", Depends(get_aiohttp_session)],
    jenkins_configuration: Annotated[
        "JenkinsConfiguration", Depends(get_jenkins_configuration)
    ],
    payload_parser: Annotated[
        "PayloadParserProtocol", Depends(get_gitlab_payload_parser)
    ],
) -> Response:
    log.info("Processing incoming webhook payload", payload=payload)

    command = payload_parser.parse(payload)

    if command is None:
        log.info("Payload was not a command.")

        return Response(status_code=status.HTTP_204_NO_CONTENT)

    if command.mr_id is not None:
        mr = gitlab.projects.get(command.project_id, lazy=True).mergerequests.get(
            command.mr_id, lazy=True
        )
        note = mr.notes.get(command.comment_id, lazy=True)
        notes = mr.notes

    elif command.issue_id is not None:
        issue = gitlab.projects.get(command.project_id, lazy=True).issues.get(
            command.issue_id, lazy=True
        )
        note = issue.notes.get(command.comment_id, lazy=True)
        notes = issue.notes
    else:
        msg = "Invalid state"
        raise ValueError(msg)

    def react(name: str) -> bool:
        try:
            note.awardemojis.create({"name": name})
        except GitlabError as exc:
            log.warning(
                "Failed to add gitlab reaction.",
                project_id=command.project_id,
                comment_id=command.comment_id,
                reaction=name,
                error=str(exc),
            )

            return False

        return True

    if not is_command_authorised(
        command=command,
        allowed_commentators=ALLOWED_COMMENTATORS,
        allowed_contributors=ALLOWED_CONTRIBUTORS,
    ):
        if react("thumbsdown"):
            log.info("Rejected unauthorised command with a thumbs-down reaction.")

        return Response(status_code=status.HTTP_204_NO_CONTENT)

    async def on_all_success() -> None:
        if react("thumbsup"):
            log.info("Confirmed build triggering with a thumbs-up reaction.")

    async def on_jenkins_failure(failures: list[JenkinsRequestError]) -> None:
        if not JENKINS_ALERT_USERS:
            log.info("Jenkins request failed but no alert users are set.")

            return

        try:
            notes.create(
                {
                    "body": build_failure_comment(
                        alert_users=JENKINS_ALERT_USERS, failures=failures
                    )
                }
            )
        except GitlabError as exc:
            log.warning(
                "Failed to post gitlab jenkins failure comment.",
                project_id=command.project_id,
                error=str(exc),
            )

            return

        log.info("Posted jenkins failure comment.")

    await schedule_builds(
        command=command,
        http_client=http_client,
        jenkins_configuration=jenkins_configuration,
        id_keys=("gl_mr", "gl_issue"),
        on_all_success=on_all_success,
        on_jenkins_failure=on_jenkins_failure,
    )

    return Response(status_code=status.HTTP_204_NO_CONTENT)
