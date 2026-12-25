// What a person does between `auth login --manual` and `--code`.
export const signInLink = ({ out }) => new URL(out.match(/https:\/\/accounts\.google\.com[^"\s]+/)[0]);
export const landing = (manual, query = "code=c") => `http://127.0.0.1:8765/?state=${signInLink(manual).searchParams.get("state")}&${query}&scope=x`;
