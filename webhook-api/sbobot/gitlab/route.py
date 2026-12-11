import os
from typing import TYPE_CHECKING, Annotated, Any

from fastapi.routing import APIRoute
import structlog
from fastapi import APIRouter, Depends, Response, status
from gitlab.exceptions import GitlabError

from sbobot.deps import (
    get_aiohttp_session,
    get_gitlab,
    get_gitlab_payload_parser,
    get_jenkins_configuration,
)
from sbobot.gitlab.auth import auth
from sbobot.jenkins import schedule_builds
from sbobot.permissions import is_command_authorised

if TYPE_CHECKING:
    import gitlab
    from aiohttp import ClientSession

    from sbobot.config import JenkinsConfiguration
    from sbobot.parser import PayloadParserProtocol

router = APIRouter(tags=["webhook"], route_class=APIRoute)

ALLOWED_COMMENTATORS = (os.environ.get("GITLAB_ADMINS") or "").split(",")
ALLOWED_CONTRIBUTORS = (os.environ.get("GITLAB_CONTRIBUTORS") or "").split(",")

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

    if not is_command_authorised(
        command=command,
        allowed_commentators=ALLOWED_COMMENTATORS,
        allowed_contributors=ALLOWED_CONTRIBUTORS,
    ):
        return Response(status_code=status.HTTP_204_NO_CONTENT)

    if command.mr_id is not None:
        mr = gitlab.projects.get(command.project_id, lazy=True).mergerequests.get(
            command.mr_id, lazy=True
        )
        note = mr.notes.get(command.comment_id, lazy=True)

    elif command.issue_id is not None:
        issue = gitlab.projects.get(command.project_id, lazy=True).issues.get(
            command.issue_id, lazy=True
        )
        note = issue.notes.get(command.comment_id, lazy=True)
    else:
        msg = "Invalid state"
        raise ValueError(msg)

    async def on_all_success() -> None:
        try:
            note.awardemojis.create({"name": "thumbsup"})
        except GitlabError as exc:
            log.warning(
                "Failed to add gitlab thumbs-up reaction.",
                project_id=command.project_id,
                comment_id=command.comment_id,
                error=str(exc),
            )
            return

        log.info("Confirmed build triggering by thumbs-upping comment.")

    await schedule_builds(
        command=command,
        http_client=http_client,
        jenkins_configuration=jenkins_configuration,
        id_keys=("gl_mr", "gl_issue"),
        on_all_success=on_all_success,
    )

    return Response(status_code=status.HTTP_204_NO_CONTENT)
