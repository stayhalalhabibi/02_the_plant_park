import CategorySections from "./CategorySections";

function Pots({ onCartUpdate, searchQuery = "" }) {
  return (
    <CategorySections
      selectedCategory="pots"
      onCartUpdate={onCartUpdate}
      searchQuery={searchQuery}
    />
  );
}

export default Pots;