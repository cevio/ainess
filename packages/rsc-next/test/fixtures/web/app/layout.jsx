import { RscNextDocument } from '@ainess/rsc-next/client'

/** @param {{ children: import('react').ReactNode }} props */
export default function Layout({ children }) {
  return <RscNextDocument><html lang="en"><body>{children}</body></html></RscNextDocument>
}
