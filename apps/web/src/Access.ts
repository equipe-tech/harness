import { Redacted } from 'effect'

const tokenKey = 'harness/access-token'

export const accessToken = () => {
  const value = sessionStorage.getItem(tokenKey)

  return value === null ? undefined : Redacted.make(value)
}

export const lockAccess = () => {
  sessionStorage.removeItem(tokenKey)

  location.assign('/')
}

export const bindAccess = (form: HTMLFormElement) => {
  const input = form.querySelector('input')
  const alert = document.getElementById('access-error')

  if (!input || !alert) {
    return
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault()

    const token = input.value.trim()

    input.value = ''

    fetch('/session', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
    }).then(
      (response) => {
        if (response.ok) {
          sessionStorage.setItem(tokenKey, token)

          location.assign('/app')
        } else {
          alert.textContent = 'The token was not accepted.'
          alert.hidden = false

          input.focus()
        }
      },
      () => {
        alert.textContent = 'Could not reach Harness.'
        alert.hidden = false
      },
    )
  })
}
