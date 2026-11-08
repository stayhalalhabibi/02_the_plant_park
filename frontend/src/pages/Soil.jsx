import CategorySections from "./CategorySections";

function Soil({ onCartUpdate, searchQuery = "" }) {
  return (
    <CategorySections
      selectedCategory="soil"
      onCartUpdate={onCartUpdate}
      searchQuery={searchQuery}
    />
  );
}

export default Soil;