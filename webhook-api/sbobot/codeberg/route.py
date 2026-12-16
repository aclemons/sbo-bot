import os
from typing import TYPE_CHECKING, Annotated, Any

import structlog
from fastapi import APIRouter, Depends, Response, status
from fastapi.routing import APIRoute
from pyforgejo.core.api_error import ApiError as PyforgejoApiError

from sbobot.codeberg.auth import auth
from sbobot.deps import (
    get_aiohttp_session,
    get_codeberg,
    get_codeberg_payload_parser,
    get_jenkins_configuration,
)
from sbobot.jenkins import (
    JenkinsRequestError,
    build_failure_comment,
    parse_alert_users,
    schedule_builds,
)
from sbobot.permissions import is_command_authorised

if TYPE_CHECKING:
    from aiohttp import ClientSession
    from pyforgejo import AsyncPyforgejoApi

    from sbobot.config import JenkinsConfiguration
    from sbobot.parser import PayloadParserProtocol

router = APIRouter(tags=["webhook"], route_class=APIRoute)

ALLOWED_COMMENTATORS = (os.environ.get("CODEBERG_ADMINS") or "").split(",")
ALLOWED_CONTRIBUTORS = (os.environ.get("CODEBERG_CONTRIBUTORS") or "").split(",")
JENKINS_ALERT_USERS = parse_alert_users(os.environ.get("CODEBERG_JENKINS_ALERT_USERS"))

log = structlog.get_logger()


@router.post(
    "/codeberg/webhook",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(auth)],
)
async def codeberg_webhook(
    payload: dict[str, Any],
    http_client: Annotated["ClientSession", Depends(get_aiohttp_session)],
    codeberg: Annotated["AsyncPyforgejoApi", Depends(get_codeberg)],
    jenkins_configuration: Annotated[
        "JenkinsConfiguration", Depends(get_jenkins_configuration)
    ],
    payload_parser: Annotated[
        "PayloadParserProtocol", Depends(get_codeberg_payload_parser)
    ],
) -> Response:
    log.info("Processing incoming webhook payload", payload=payload)

    command = payload_parser.parse(payload)

    if command is None:
        log.info("Payload was not a command.")

        return Response(status_code=status.HTTP_204_NO_CONTENT)

    async def react(content: str) -> bool:
        if "/" not in command.repo:
            log.warning(
                "Cannot react: repo name was not owner/repo.",
                repo=command.repo,
                comment_id=command.comment_id,
            )

            return False

        owner, repo = command.repo.split("/", maxsplit=1)

        try:
            await codeberg.issue.post_comment_reaction(
                owner=owner,
                repo=repo,
                id=command.comment_id,
                content=content,
            )
        except PyforgejoApiError as exc:
            log.warning(
                "Failed to add codeberg reaction.",
                repo=command.repo,
                comment_id=command.comment_id,
                reaction=content,
                error=str(exc),
            )
            return False

        return True

    if not is_command_authorised(
        command=command,
        allowed_commentators=ALLOWED_COMMENTATORS,
        allowed_contributors=ALLOWED_CONTRIBUTORS,
    ):
        if await react("-1"):
            log.info("Rejected unauthorised command with a thumbs-down reaction.")

        return Response(status_code=status.HTTP_204_NO_CONTENT)

    async def on_all_success() -> None:
        if await react("+1"):
            log.info("Confirmed build triggering with a thumbs-up reaction.")

    async def on_jenkins_failure(failures: list[JenkinsRequestError]) -> None:
        if not JENKINS_ALERT_USERS:
            log.info("Jenkins request failed but no alert users are set.")

            return

        index = command.mr_id if command.mr_id is not None else command.issue_id
        if "/" not in command.repo or index is None:
            log.warning(
                "Jenkins request failed but there is nowhere to post a comment.",
                repo=command.repo,
            )

            return

        owner, repo = command.repo.split("/", maxsplit=1)

        try:
            await codeberg.issue.create_comment(
                owner=owner,
                repo=repo,
                index=index,
                body=build_failure_comment(
                    alert_users=JENKINS_ALERT_USERS, failures=failures
                ),
            )
        except PyforgejoApiError as exc:
            log.warning(
                "Failed to post codeberg jenkins failure comment.",
                repo=command.repo,
                index=index,
                error=str(exc),
            )

            return

        log.info("Posted jenkins failure comment.")

    await schedule_builds(
        command=command,
        http_client=http_client,
        jenkins_configuration=jenkins_configuration,
        id_keys=("cb_pr", "cb_issue"),
        on_all_success=on_all_success,
        on_jenkins_failure=on_jenkins_failure,
    )

    return Response(status_code=status.HTTP_204_NO_CONTENT)
