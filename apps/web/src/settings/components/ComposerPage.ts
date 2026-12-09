import type { Html } from 'effect/ui/html'
import { Switch } from 'effect/ui/kit'

export const composerPage = <M>(
  h: Html.H<M>,
  skillsInSlashMenu: boolean,
  toggled: (checked: boolean) => M,
) =>
  h.div.class('settings-page').children(
    h.h1.class('settings-title').children('Composer'),
    h.div.class('settings-rows').children(
      h.div.class('settings-row').children(
        h.div
          .class('settings-row-text')
          .children(
            h.span
              .class('settings-row-title')
              .attr('id', 'skills-in-slash-menu')
              .children('Show skills in slash menu'),
            h.span
              .class('settings-row-detail')
              .attr('id', 'skills-in-slash-menu-detail')
              .children('Also list skills in the / menu. Type $ to list only skills.'),
          ),
        Switch(h, {
          props: { checked: skillsInSlashMenu },
          onToggle: ({ checked }) => toggled(checked),
          view: (parts) =>
            parts
              .root(
                h.button.class('switch').attrs({
                  type: 'button',
                  'aria-labelledby': 'skills-in-slash-menu',
                  'aria-describedby': 'skills-in-slash-menu-detail',
                }),
              )
              .children(parts.thumb(h.span.class('switch-thumb'))),
        }),
      ),
    ),
  )
